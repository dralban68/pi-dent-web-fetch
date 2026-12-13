/** Reformat task tests (specs/web-fetch.md#tests): the task, standalone and through pi-dent's extension task API v2. */

import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import {
  access,
  chmod,
  mkdir,
  readFile,
  readdir,
  rm,
  stat,
  utimes,
  writeFile,
} from "node:fs/promises";
import { existsSync } from "node:fs";
import fsp from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { dirname, join } from "node:path";
import { mock, test, type TestContext } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";

import type { WebConfig } from "../lib/config.ts";
import { sha256 } from "../lib/cache.ts";
import { CHANNEL, EXTENSION } from "../lib/extension-task.ts";
import { REPLACED_CAUSE } from "../lib/reformat-job.ts";
import { createReformatInstance, type ReformatInstance } from "../lib/reformat-task.ts";
import {
  call,
  resultText,
  startServer,
  stubRegistry,
  tempDir,
  text,
  type CallOptions,
  type StubModel,
  type StubReply,
} from "./helpers.ts";
import {
  taskBus,
  type BusOptions,
  type FakeJob,
  type JobModule,
  type Settlement,
} from "./helpers/task-bus.ts";

const CONFIG: WebConfig = { reformatModel: "stub/fast", diagnostics: [] };
/** A chunk budget of 80 characters: each block of `body` is a chunk of its own. */
const MODELS: StubModel[] = [
  { provider: "stub", id: "fast", maxTokens: 40, reasoning: false },
  { provider: "stub", id: "other", maxTokens: 40, reasoning: false },
];

const block = (index: number): string => `p${index} ${"x".repeat(50)}`;
const body = (count: number): string =>
  `${Array.from({ length: count }, (_, index) => block(index)).join("\n\n")}\n`;
/** Blocks of a page refetched over the entry's: their text differs, so the extraction does too. */
const reformatted = (count: number): string =>
  `${Array.from({ length: count }, (_, index) => `q${index} ${"x".repeat(50)}`).join("\n\n")}\n`;
/** Emphasis passes the exact-content check and makes the output differ from the extraction. */
const emphasis = (prompt: string): StubReply => ({ text: `_${prompt}_` });
const chunkOf = (prompt: string): number => Number(/^p(\d+) /.exec(prompt)?.[1] ?? -1);

/** A completion per chunk that answers once the test opens its gate. */
function gated() {
  const opened = new Map<number, () => void>();
  const waits = new Map<number, Promise<void>>();
  const gate = (index: number): Promise<void> => {
    let wait = waits.get(index);
    if (wait === undefined) {
      wait = new Promise<void>((resolve) => opened.set(index, resolve));
      waits.set(index, wait);
    }
    return wait;
  };
  return {
    reply: async (prompt: string): Promise<StubReply> => {
      await gate(chunkOf(prompt));
      return emphasis(prompt);
    },
    open(index: number): void {
      void gate(index);
      opened.get(index)?.();
    },
  };
}

/** Waits until `check` holds, polling the files the task writes. */
async function until(check: () => Promise<boolean>, ms = 3000): Promise<void> {
  const end = performance.now() + ms;
  while (!(await check())) {
    if (performance.now() > end) throw new Error("the condition was not met in time");
    await sleep(10);
  }
}

/** Waits until `check` holds, turning the event loop over: for a test under a faked clock. */
async function flushUntil(check: () => boolean, turns = 1000): Promise<void> {
  for (let turn = 0; turn < turns; turn += 1) {
    if (check()) return;
    await new Promise((next) => setImmediate(next));
  }
  throw new Error("the condition was not met in time");
}

/** One event loop turn, under a faked clock. */
const turn = (): Promise<void> => new Promise((next) => setImmediate(next));

/** The job module of the extension: what the `register` request names. */
const JOB_MODULE = new URL("../lib/reformat-job.ts", import.meta.url).href;
/** A job module of the test whose `run` settles only when the test releases it. */
const HELD = "file:///fake/held-job.ts";

/** Job modules for the fake bus: `HELD`, and the release of each held job. */
function heldModules() {
  const releases = new Map<string, (value: Settlement) => void>();
  const jobIdOf = (input: unknown): string => String((input as { jobId: string }).jobId);
  const held: JobModule = {
    run: (input) => new Promise<Settlement>((settle) => releases.set(jobIdOf(input), settle)),
  };
  return {
    modules: { [HELD]: held },
    /** Settles the job, so it leaves the job table and a queued job of the key starts. */
    release: (job: FakeJob, value: Settlement) => releases.get(jobIdOf(job.input))?.(value),
  };
}

/**
 * A job of this entry's key that only settles when the test lets it: it starts at once, so a
 * `register` of the key while it is stopping is queued behind it.
 */
function heldJob(fake: ReturnType<typeof taskBus>, key: string, sourceSha256 = "held"): FakeJob {
  fake.bus.emit(CHANNEL, {
    action: "register",
    extension: EXTENSION,
    label: "Reformat (stub/fast)",
    key,
    module: HELD,
    input: { jobId: randomUUID(), model: "stub/fast", sourceSha256, budget: 900_000 },
  });
  const job = fake.jobs.at(-1);
  if (job === undefined) throw new Error("the fake bus registered no job");
  return job;
}

/** The fake pi-dent of a test, its jobs' completions through the test's model registry. */
const busFor = (
  s: { readonly stub: { readonly registry: BusOptions["registry"] } },
  options: Omit<BusOptions, "registry"> = {},
) => taskBus({ registry: s.stub.registry, ...options });

const exists = (path: string): Promise<boolean> =>
  access(path).then(
    () => true,
    () => false,
  );

async function setup(
  t: TestContext,
  count: number,
  reply: (prompt: string, index: number) => StubReply | Promise<StubReply> = emphasis,
) {
  const server = await startServer(t);
  const cwd = await tempDir(t);
  server.route("/doc", text(body(count)));
  const stub = stubRegistry(reply, MODELS);
  const instance = createReformatInstance();
  const url = `${server.origin}/doc`;
  const go = (
    params: { action?: "fetch" | "reformat"; timeout?: number; refresh?: boolean } = {},
    options: CallOptions = {},
  ) =>
    call(
      cwd,
      { url, action: "reformat", ...params },
      { config: CONFIG, registry: stub.registry, instance, ...options },
    );
  const first = await call(cwd, { url }, { config: CONFIG, registry: stub.registry, instance });
  const dir = dirname(join(cwd, first.details.path));
  const meta = async () => JSON.parse(await readFile(join(dir, "meta.json"), "utf8"));
  const content = () => readFile(join(dir, "content.md"), "utf8");
  const chunkFile = async (index: number) =>
    JSON.parse(await readFile(join(dir, "reformat", `${index}.json`), "utf8"));
  const hasChunkFile = (index: number) =>
    stat(join(dir, "reformat", `${index}.json`)).then(
      () => true,
      () => false,
    );
  const settled = async () => ((await meta()).reformat?.state ?? "running") !== "running";
  return {
    server,
    cwd,
    stub,
    instance,
    url,
    go,
    dir,
    meta,
    content,
    chunkFile,
    hasChunkFile,
    settled,
  };
}

const line = (result: Awaited<ReturnType<typeof call>>, prefix: string): string =>
  resultText(result)
    .split("\n")
    .find((each) => each.startsWith(prefix)) ?? "";

// specs/web-fetch.md#reformat-task, specs/web-fetch.md#reformat-progress, specs/web-fetch.md#result-text: standalone.
test("standalone: with no events the task runs with the call's registry and ends done with its report", async (t) => {
  const s = await setup(t, 3);
  const result = await s.go();
  assert.equal(
    line(result, "Reformat: "),
    `Reformat: stub/fast: running in this process without a task row; its state is in ${result.details.metaPath}`,
  );
  assert.deepEqual(result.details.task, { taskId: null, joined: false });
  await s.instance.idle();
  const meta = await s.meta();
  assert.equal(meta.reformat.state, "done");
  assert.equal(meta.reformat.pending, 0);
  assert.equal(meta.contentModel, "stub/fast");
  assert.equal(
    meta.reformat.report,
    `Reformat of ${s.url} finished: stub/fast: 3 of 3 chunks reformatted. Read ${join(s.dir, "content.md")}.`,
  );
  assert.equal(await s.content(), `${[0, 1, 2].map((i) => `_${block(i)}_`).join("\n\n")}\n`);
  assert.deepEqual(s.stub.finds, ["stub/fast", "stub/fast", "stub/fast"]);
  const shown = await s.go({ action: "fetch" });
  assert.equal(line(shown, "Reformat: "), "Reformat: stub/fast: 3 of 3 chunks reformatted");
});

// specs/web-fetch.md#reuse: no `result` from `probe` means standalone.
test("standalone: a bus that leaves probe unanswered runs the task in this process", async (t) => {
  const s = await setup(t, 2);
  const fake = busFor(s, { silent: true });
  const result = await s.go({}, { events: fake.bus });
  assert.equal(result.details.task?.taskId, null);
  await s.instance.idle();
  assert.deepEqual(fake.actions(), ["probe"]);
  assert.equal((await s.meta()).reformat.state, "done");
});

// specs/web-fetch.md#reformat-task (step 1), specs/web-fetch.md#reformat-progress, specs/web-fetch.md#result-text.
test("progress: each settled chunk has its file and its counts in meta.json, a timed-out one included; content.md stays the extraction", async (t) => {
  const gates = gated();
  const s = await setup(t, 2, (prompt) =>
    chunkOf(prompt) === 1 ? { hang: true } : gates.reply(prompt),
  );
  const extraction = await s.content();
  await s.go({}, { limits: { chunk: 300 } });
  gates.open(0);
  await until(async () => (await s.meta()).reformat?.parts?.[0]?.result === "reformatted");
  const after = await s.meta();
  assert.equal(after.reformat.state, "running");
  assert.equal(after.reformat.pending, 1);
  assert.ok(after.reformat.progressAt >= after.reformat.startedAt);
  assert.deepEqual(await s.chunkFile(0), {
    model: "stub/fast",
    sourceSha256: after.extractedSha256,
    chunkSha256: sha256(block(0)),
    result: "reformatted",
    text: `_${block(0)}_`,
  });
  assert.equal(await s.content(), extraction);
  const shown = await s.go({ action: "fetch" });
  assert.match(
    line(shown, "Reformat: "),
    /^Reformat: stub\/fast: running, 1 of 2 chunks settled, last progress \d{4}-/,
  );
  await s.instance.idle();
  assert.equal(await s.hasChunkFile(1), false);
  const done = await s.meta();
  assert.equal(done.reformat.state, "done");
  assert.deepEqual(done.reformat.kept, { "timed out": 1 });
});

// specs/web-fetch.md#reformat-progress: the counts and lines through the controller.
test("progress: the controller gets the counts at the start and a line per settled chunk", async (t) => {
  const s = await setup(t, 2, (prompt) =>
    chunkOf(prompt) === 1 ? { text: "other words" } : emphasis(prompt),
  );
  const fake = busFor(s);
  await s.go({}, { events: fake.bus });
  const job = fake.jobs[0];
  assert.ok(job !== undefined);
  await job.settled;
  assert.deepEqual(job.progress[0], { counts: { total: 2, reformatted: 0, pending: 2 } });
  const lines = job.progress
    .slice(1)
    .map((update) => update.line)
    .toSorted();
  assert.deepEqual(lines, ["chunk 1 of 2: reformatted", "chunk 2 of 2: text changed"]);
  assert.deepEqual(job.progress.at(-1)?.counts, {
    total: 2,
    reformatted: 1,
    pending: 0,
    "text changed": 1,
  });
});

// specs/web-fetch.md#reuse: one task per entry in a process; joins keep its model and budget.
test("join: calls while a standalone task runs join it, also from a second tool instance, with the model and budget notices", async (t) => {
  const gates = gated();
  const s = await setup(t, 2, gates.reply);
  await s.go();
  const again = await s.go();
  assert.deepEqual(again.details.task, { taskId: null, joined: true });
  const other = await s.go(
    { timeout: 60 },
    {
      config: { reformatModel: "stub/other", diagnostics: [] },
      instance: createReformatInstance(),
    },
  );
  assert.deepEqual(other.details.task, { taskId: null, joined: true });
  assert.match(line(other, "Reformat: "), /^Reformat: stub\/fast: running in this process/);
  assert.ok(
    other.details.notices.includes(
      "Reformat by stub/fast already running; stub/other not started.",
    ),
  );
  assert.ok(
    other.details.notices.includes("Joined task in this process; its budget of 900 s is kept."),
  );
  gates.open(0);
  gates.open(1);
  await s.instance.idle();
  assert.equal(s.stub.prompts.length, 2);
  assert.equal((await s.meta()).reformat.model, "stub/fast");
});

// specs/web-fetch.md#reformat-task: the budget; specs/web-fetch.md#reuse: a later call resumes.
test("budget: a model slower than the budget leaves interrupted with its line; a second call sends only the rest", async (t) => {
  let slow = true;
  const s = await setup(t, 3, (prompt) =>
    slow && chunkOf(prompt) > 0 ? { hang: true } : emphasis(prompt),
  );
  await s.go({ timeout: 0.3 });
  await s.instance.idle();
  const meta = await s.meta();
  assert.equal(meta.reformat.state, "interrupted");
  assert.equal(
    meta.reformat.report,
    `Reformat of ${s.url} stopped at its time limit of 0.3 s: 1 of 3 chunks settled, 2 pending. Call WebFetch with action "reformat" again to continue.`,
  );
  assert.equal(await s.hasChunkFile(0), true);
  const shown = await s.go({ action: "fetch" });
  assert.equal(
    line(shown, "Reformat: "),
    "Reformat: stub/fast: interrupted, 1 of 3 chunks settled",
  );
  assert.ok(
    shown.details.notices.includes(
      'Reformat was interrupted; call WebFetch with action "reformat" to resume it.',
    ),
  );
  slow = false;
  const sent = s.stub.prompts.length;
  await s.go();
  await s.instance.idle();
  assert.deepEqual(s.stub.prompts.slice(sent).toSorted(), [block(1), block(2)]);
  assert.equal((await s.meta()).reformat.state, "done");
});

// specs/web-fetch.md#reformat-task, specs/web-fetch.md#test-seam: the budget is armed in steps, so
// one above the longest timer does not end the task at once.
test("budget: a budget above 2147484 s does not end the task before its time", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
  const s = await setup(t, 1, () => ({ hang: true }));
  const fake = busFor(s);
  const started = await s.go({ timeout: 2_147_485 }, { events: fake.bus });
  assert.deepEqual(started.details.task, { taskId: "t1", joined: false });
  const job = fake.jobs[0];
  assert.ok(job !== undefined);
  await flushUntil(() => job.progress.length > 0);
  t.mock.timers.tick(1000);
  await turn();
  assert.equal(job.settledAt, 0, "the task runs on a second into its budget of 2147485 s");
  assert.equal((await s.meta()).reformat.state, "running");
  // Ended by its job's kill, not by the budget: the stop grace settles it within 1000 ms.
  const killedAt = fake.kill(job);
  const settled = await job.settled;
  assert.equal(settled.status, "cancelled");
  assert.ok(job.settledAt - killedAt <= 1000);
});

// specs/web-fetch.md#reformat-task: `session_shutdown` aborts a standalone task.
test("standalone: session_shutdown with chunks in flight leaves interrupted within 1000 ms", async (t) => {
  const s = await setup(t, 3, () => ({ hang: true }));
  await s.go();
  await until(async () => (await s.meta()).reformat?.state === "running");
  const start = performance.now();
  await s.instance.shutdown();
  assert.ok(performance.now() - start <= 1000);
  const meta = await s.meta();
  assert.equal(meta.reformat.state, "interrupted");
  assert.equal(
    meta.reformat.report,
    `Reformat of ${s.url} cancelled (the session ended): 0 of 3 chunks settled, 3 pending. Call WebFetch with action "reformat" again to continue.`,
  );
});

// specs/web-fetch.md#reformat-progress: a failed last write of a standalone task reaches the UI.
test("failures: a failing chunk write with a failing last write adds its line and sends the notify warning", async (t) => {
  const gates = gated();
  const s = await setup(t, 2, gates.reply);
  const warnings: string[] = [];
  await s.go({}, { notify: (message) => warnings.push(message) });
  await until(async () => (await s.meta()).reformat?.state === "running");
  await chmod(s.dir, 0o500);
  try {
    gates.open(0);
    await s.instance.idle();
  } finally {
    await chmod(s.dir, 0o700);
  }
  assert.equal(warnings.length, 1);
  assert.match(
    warnings[0] ?? "",
    new RegExp(`^pi-dent-web-fetch: Reformat of ${s.url} failed: cannot write the cache entry `),
  );
  // The interrupted state could not be recorded: `running` until orphaned.
  assert.equal((await s.meta()).reformat.state, "running");
});

// specs/web-fetch.md#reformat-progress: with no UI, a failed last write of a standalone task is a process warning.
test("failures: with no UI, a failing last write of a standalone task emits the text as a process warning", async (t) => {
  if (process.getuid?.() === 0) {
    t.skip("a folder the user cannot write needs a user that is not root");
    return;
  }
  const gates = gated();
  const s = await setup(t, 2, gates.reply);
  const warnings: string[] = [];
  const onWarning = (warning: Error): void => {
    if (warning.message.startsWith("pi-dent-web-fetch: ")) warnings.push(warning.message);
  };
  process.on("warning", onWarning);
  t.after(() => process.off("warning", onWarning));
  await s.go();
  await until(async () => (await s.meta()).reformat?.state === "running");
  await chmod(s.dir, 0o500);
  try {
    gates.open(0);
    await s.instance.idle();
  } finally {
    await chmod(s.dir, 0o700);
  }
  // `process.emitWarning` delivers on the next tick.
  await turn();
  assert.equal(warnings.length, 1);
  assert.match(
    warnings[0] ?? "",
    new RegExp(`^pi-dent-web-fetch: Reformat of ${s.url} failed: cannot write the cache entry `),
  );
});

// specs/web-fetch.md#reformat-task: a failed chunk-file write ends `failed`, recording `interrupted`.
test("failures: a failing chunk-file write leaves interrupted with the failed line and the unreadable-file line", async (t) => {
  const s = await setup(t, 2);
  await mkdir(join(s.dir, "reformat", "0.json", "blocker"), { recursive: true });
  const fake = busFor(s);
  await s.go({}, { events: fake.bus });
  const settled = await fake.jobs[0]?.settled;
  assert.equal(settled?.status, "failed");
  const [first, second] = (settled?.result ?? "").split("\n");
  assert.match(
    first ?? "",
    new RegExp(`^Reformat of ${s.url} failed: cannot write the cache entry ${s.dir}: `),
  );
  assert.equal(second, "Unreadable reformat chunk files ignored: 1.");
  const meta = await s.meta();
  assert.equal(meta.reformat.state, "interrupted");
  assert.equal(meta.reformat.report, settled?.result);
});

// specs/web-fetch.md#reformat-task: chunk files are used only when valid for the task.
test("chunk files: a valid set settles completed with no completion; one of another chunk is sent again", async (t) => {
  const s = await setup(t, 2);
  await s.go();
  await s.instance.idle();
  const sent = s.stub.prompts.length;
  const file = await s.chunkFile(1);
  await writeFile(
    join(s.dir, "reformat", "1.json"),
    JSON.stringify({ ...file, chunkSha256: sha256("another chunk") }),
  );
  // An entry of another model's task: the files of stub/fast stay valid for stub/fast.
  const fake = busFor(s);
  const meta = await s.meta();
  meta.reformat.parts[1].result = "model error";
  meta.reformat.kept = { "model error": 1 };
  meta.reformat.reformatted = 1;
  await writeFile(join(s.dir, "meta.json"), JSON.stringify(meta));
  // The edited meta.json no longer matches the files' hashes only if content changed; it did not.
  await s.go({}, { events: fake.bus });
  await fake.jobs[0]?.settled;
  assert.deepEqual(s.stub.prompts.slice(sent), [block(1)]);
  const before = s.stub.prompts.length;
  const again = busFor(s);
  const meta2 = await s.meta();
  meta2.reformat.state = "interrupted";
  await writeFile(join(s.dir, "meta.json"), JSON.stringify(meta2));
  await s.go({}, { events: again.bus });
  const settled = await again.jobs[0]?.settled;
  assert.equal(settled?.status, "completed");
  assert.equal(s.stub.prompts.length, before);
});

// specs/web-fetch.md#entry-layout, specs/web-fetch.md#result-text: `contentModel` while a second model runs.
test("contentModel: a second model's task shows the first model's output until it ends", async (t) => {
  const gates = gated();
  const s = await setup(t, 1, (prompt, index) =>
    index === 0 ? emphasis(prompt) : gates.reply(prompt),
  );
  await s.go();
  await s.instance.idle();
  const second: CallOptions = { config: { reformatModel: "stub/other", diagnostics: [] } };
  await s.go({}, second);
  await until(async () => (await s.meta()).reformat?.model === "stub/other");
  const shown = await s.go({ action: "fetch" });
  assert.match(
    line(shown, "Reformat: "),
    /^Reformat: stub\/other: running, 0 of 1 chunks settled, last progress \S+; content\.md holds the output of stub\/fast$/,
  );
  assert.equal(shown.details.contentModel, "stub/fast");
  gates.open(0);
  await s.instance.idle();
  const after = await s.go({ action: "fetch" });
  assert.equal(after.details.contentModel, "stub/other");
  assert.equal(line(after, "Reformat: "), "Reformat: stub/other: 1 of 1 chunks reformatted");
});

// specs/web-fetch.md#writing, specs/web-fetch.md#reformat-task: a refetch keeps or replaces the task's entry.
test("refetch: an unchanged extraction keeps the task; a changed one leaves reformat null, no chunk file, and the replaced line", async (t) => {
  const gates = gated();
  const s = await setup(t, 2, gates.reply);
  const fake = busFor(s);
  await s.go({}, { events: fake.bus });
  gates.open(0);
  await until(() => s.hasChunkFile(0));
  await s.go({ action: "fetch", refresh: true });
  assert.equal((await s.meta()).reformat.state, "running");
  s.server.route("/doc", text(body(3)));
  await s.go({ action: "fetch", refresh: true });
  gates.open(1);
  const settled = await fake.jobs[0]?.settled;
  assert.deepEqual(settled, {
    status: "cancelled",
    result: `Reformat of ${s.url} stopped: the entry was replaced by a newer fetch.`,
  });
  assert.equal((await s.meta()).reformat, null);
  assert.deepEqual(await readdir(s.dir).then((names) => names.includes("reformat")), false);
});

// specs/web-fetch.md#reuse: a task of this process for another extraction is stopped, never joined.
test("refetch: standalone, a running task for the previous extraction is stopped and a new one started", async (t) => {
  let hang = true;
  const s = await setup(t, 2, (prompt) => (hang ? { hang: true } : emphasis(prompt)));
  await s.go();
  await until(async () => (await s.meta()).reformat?.state === "running");
  s.server.route("/doc", text(body(3)));
  await s.go({ action: "fetch", refresh: true });
  assert.equal((await s.meta()).reformat, null);
  hang = false;
  const second = await s.go();
  assert.deepEqual(second.details.task, { taskId: null, joined: false });
  assert.ok(
    second.details.notices.includes(
      "Reformat task for the previous extraction stopped; a new task started.",
    ),
  );
  await s.instance.idle();
  const meta = await s.meta();
  assert.equal(meta.reformat.state, "done");
  assert.equal(meta.reformat.sourceSha256, meta.extractedSha256);
  assert.equal(
    meta.reformat.report,
    `Reformat of ${s.url} finished: stub/fast: 3 of 3 chunks reformatted. Read ${join(s.dir, "content.md")}.`,
  );
});

// specs/web-fetch.md#reuse, case 3: `cancel` with the replaced cause text, then a `register` that
// pi-dent queues until the stopped job has left its job table.
test("refetch: through pi-dent, the previous job is cancelled and a new one queued behind it", async (t) => {
  let hang = true;
  const s = await setup(t, 2, (prompt) => (hang ? { hang: true } : emphasis(prompt)));
  const fake = busFor(s);
  const started = await s.go({}, { events: fake.bus });
  assert.deepEqual(started.details.task, { taskId: "t1", joined: false });
  await until(async () => (await s.meta()).reformat?.state === "running");
  s.server.route("/doc", text(body(3)));
  await s.go({ action: "fetch", refresh: true });
  hang = false;
  const before = fake.actions().length;
  const second = await s.go({}, { events: fake.bus });
  assert.deepEqual(second.details.task, { taskId: "t2", joined: false });
  assert.ok(
    second.details.notices.includes(
      "Reformat task for the previous extraction stopped; a new task started.",
    ),
  );
  // The stopped job's `onEnd` can ask `find` before the call returns: only the call's own requests.
  assert.deepEqual(fake.actions().slice(before, before + 4), [
    "probe",
    "find",
    "cancel",
    "register",
  ]);
  const cancel = fake.requests.find((request) => request.action === "cancel");
  assert.deepEqual(cancel, {
    action: "cancel",
    extension: EXTENSION,
    key: s.dir,
    reason: REPLACED_CAUSE,
  });
  const [stopped, next] = fake.jobs;
  assert.ok(stopped !== undefined && next !== undefined);
  assert.equal(next.queuedAfter, stopped);
  // specs/web-fetch.md#reformat-progress: a task the call stopped settles as for a replaced entry.
  assert.deepEqual(await stopped.settled, {
    status: "cancelled",
    result: `Reformat of ${s.url} stopped: the entry was replaced by a newer fetch.`,
  });
  assert.equal((await next.settled).status, "completed");
  const meta = await s.meta();
  assert.equal(meta.reformat.state, "done");
  assert.equal(meta.reformat.sourceSha256, meta.extractedSha256);
});

// specs/web-fetch.md#reuse: a queued job for the previous extraction is cancelled before its start,
// never joined, and the new job is queued behind the stopping one.
test("refetch: a queued job for the previous extraction is cancelled and never joined", async (t) => {
  const s = await setup(t, 2);
  const h = heldModules();
  const fake = busFor(s, { modules: h.modules });
  const first = heldJob(fake, s.dir);
  await turn();
  fake.kill(first);
  // While t1 is stopping, a call registers a job of the key: pi-dent queues it behind t1.
  const queued = await s.go({}, { events: fake.bus });
  assert.deepEqual(queued.details.task, { taskId: "t2", joined: false });
  const doomed = fake.jobs[1];
  assert.ok(doomed !== undefined);
  assert.equal(doomed.queuedAfter, first);
  assert.equal(doomed.started, false, "t2 waits for t1 to leave the job table");
  // The page changes: `find` gives t2's input, of the previous extraction, so the call cancels the
  // key's jobs and registers a job queued behind t1, the one still stopping.
  s.server.route("/doc", text(reformatted(3)));
  const second = await s.go({ refresh: true }, { events: fake.bus });
  assert.deepEqual(second.details.task, { taskId: "t3", joined: false });
  assert.ok(
    second.details.notices.includes(
      "Reformat task for the previous extraction stopped; a new task started.",
    ),
    second.details.notices.join(" / "),
  );
  assert.deepEqual(await doomed.settled, {
    status: "cancelled",
    result: `Extension task cancelled before it started: ${REPLACED_CAUSE}`,
  });
  assert.equal(doomed.started, false);
  const fresh = fake.jobs[2];
  assert.ok(fresh !== undefined);
  assert.equal(fresh.queuedAfter, first);
  h.release(first, { status: "cancelled", result: "stopped" });
  assert.equal((await fresh.settled).status, "completed");
  const meta = await s.meta();
  assert.equal(meta.reformat.state, "done");
  assert.equal(meta.reformat.sourceSha256, meta.extractedSha256);
});

// specs/web-fetch.md#reuse: two calls that stopped the same task start one task for the new extraction;
// the second joins the first instead of starting a task of its own.
test("refetch: two callers that stopped the old task start one new task, the other joining it", async (t) => {
  let hang = true;
  const s = await setup(t, 3, (prompt) => (hang ? { hang: true } : emphasis(prompt)));
  await s.go();
  await until(async () => (await s.meta()).reformat?.state === "running");
  s.server.route("/doc", text(body(2)));
  await s.go({ action: "fetch", refresh: true });
  hang = false;
  const [a, b] = await Promise.all([s.go(), s.go()]);
  await s.instance.idle();
  assert.deepEqual([a.details.task, b.details.task].map((task) => task?.joined).toSorted(), [
    false,
    true,
  ]);
  const stoppedNotices = [a, b].filter((result) =>
    result.details.notices.includes(
      "Reformat task for the previous extraction stopped; a new task started.",
    ),
  );
  assert.equal(stoppedNotices.length, 1, "only the call that started the task reports it");
  // Three chunks of the first extraction, then two of the new one, each sent once.
  assert.equal(s.stub.prompts.length, 5);
  const meta = await s.meta();
  assert.equal(meta.reformat.state, "done");
  assert.equal(meta.reformat.chunks, 2);
  assert.equal(meta.reformat.reformatted, 2);
});

// specs/web-fetch.md#reuse: registration through pi-dent.
test("start: a registered task returns at once with its ID and settles completed with its first line", async (t) => {
  const gates = gated();
  const s = await setup(t, 2, gates.reply);
  const fake = busFor(s);
  const extracted = (await s.meta()).extractedSha256;
  const result = await s.go(
    {},
    { events: fake.bus, toolCallId: "tc-7", limits: { chunk: 4000.2, lockLease: 8000 } },
  );
  assert.equal(line(result, "Reformat: "), "Reformat: stub/fast: task t1 started");
  assert.deepEqual(result.details.task, { taskId: "t1", joined: false });
  const register = fake.requests.find((request) => request.action === "register");
  assert.ok(register !== undefined);
  const { onEnd, input, ...fields } = register;
  assert.deepEqual(fields, {
    action: "register",
    extension: "pi-dent-web-fetch",
    label: `Reformat ${s.url} (stub/fast)`,
    key: s.dir,
    toolCallId: "tc-7",
    module: JOB_MODULE,
    output: "progress",
  });
  assert.equal(typeof onEnd, "function");
  const { jobId, ...rest } = input as { jobId: string };
  assert.match(jobId, /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
  assert.deepEqual(rest, {
    entry: s.dir,
    canonicalUrl: s.url,
    model: "stub/fast",
    provider: "stub",
    id: "fast",
    maxTokens: 40,
    reasoning: null,
    budget: 900_000,
    sourceSha256: extracted,
    pid: process.pid,
    limits: {
      chunk: 4001,
      heartbeat: 30_000,
      stop: 700,
      orphan: 90_000,
      lockRefresh: 1000,
      lockLease: 8000,
    },
  });
  // The call returned before any chunk settled.
  assert.equal(await s.hasChunkFile(0), false);
  gates.open(0);
  gates.open(1);
  const settled = await fake.jobs[0]?.settled;
  const first = `Reformat of ${s.url} finished: stub/fast: 2 of 2 chunks reformatted. Read ${join(s.dir, "content.md")}.`;
  assert.deepEqual(settled, { status: "completed", result: first });
  const meta = await s.meta();
  assert.equal(meta.reformat.state, "done");
  assert.equal(meta.reformat.pid, process.pid);
  assert.equal(meta.reformat.report, first);
  assert.equal(await s.content(), `${[0, 1].map((i) => `_${block(i)}_`).join("\n\n")}\n`);
});

// specs/web-fetch.md#reuse: joining a live job.
test("join: two calls at once give one run, the same task ID and joined", async (t) => {
  const s = await setup(t, 3);
  const fake = busFor(s);
  const [a, b] = await Promise.all([
    s.go({}, { events: fake.bus }),
    s.go({}, { events: fake.bus }),
  ]);
  assert.deepEqual(
    [a.details.task, b.details.task],
    [
      { taskId: "t1", joined: false },
      { taskId: "t1", joined: true },
    ],
  );
  await fake.jobs[0]?.settled;
  assert.equal(fake.runs(), 1);
  assert.equal(s.stub.prompts.length, 3);
});

// specs/web-fetch.md#reuse: joins through pi-dent, from a second instance, another model and budget.
test("join: a second instance and a call with another model and budget join the job with both notices", async (t) => {
  const gates = gated();
  const s = await setup(t, 3, gates.reply);
  const fake = busFor(s);
  const first = await s.go({}, { events: fake.bus });
  assert.deepEqual(first.details.task, { taskId: "t1", joined: false });
  const same = await s.go({}, { events: fake.bus, instance: createReformatInstance() });
  assert.deepEqual(same.details.task, { taskId: "t1", joined: true });
  assert.deepEqual(same.details.notices, []);
  const other = await s.go(
    { timeout: 60 },
    {
      events: fake.bus,
      config: { reformatModel: "stub/other", diagnostics: [] },
      instance: createReformatInstance(),
    },
  );
  assert.deepEqual(other.details.task, { taskId: "t1", joined: true });
  assert.equal(line(other, "Reformat: "), "Reformat: stub/fast: task t1 joined");
  assert.ok(
    other.details.notices.includes(
      "Reformat by stub/fast already running; stub/other not started.",
    ),
  );
  assert.ok(other.details.notices.includes("Joined task t1; its budget of 900 s is kept."));
  const labels = fake.requests
    .filter((request) => request.action === "register")
    .map((request) => request.label);
  assert.deepEqual(
    labels,
    Array.from({ length: 3 }, () => `Reformat ${s.url} (stub/fast)`),
  );
  gates.open(0);
  gates.open(1);
  gates.open(2);
  const settled = await fake.jobs[0]?.settled;
  assert.equal(settled?.status, "completed");
  assert.equal(fake.runs(), 1);
  assert.equal(s.stub.prompts.length, 3);
});

// specs/web-fetch.md#reformat-progress: a chunk kept as timed out is in the controller's counts.
test("progress: a timed-out chunk is in the controller's counts and its line", async (t) => {
  const s = await setup(t, 2, (prompt) =>
    chunkOf(prompt) === 1 ? { hang: true } : emphasis(prompt),
  );
  const fake = busFor(s);
  await s.go({}, { events: fake.bus, limits: { chunk: 200 } });
  const job = fake.jobs[0];
  assert.ok(job !== undefined);
  const settled = await job.settled;
  assert.equal(settled.status, "completed");
  assert.deepEqual(job.progress.at(-1)?.counts, {
    total: 2,
    reformatted: 1,
    pending: 0,
    "timed out": 1,
  });
  assert.ok(job.progress.some((update) => update.line === "chunk 2 of 2: timed out"));
  assert.deepEqual((await s.meta()).reformat.kept, { "timed out": 1 });
});

// specs/web-fetch.md#reuse, pi-dent-agent extension-task-api.md §3.1: a register whose key
// names only a stopping job is queued behind it.
test("kill: a call while the entry's job is stopping registers a queued job that runs after it leaves", async (t) => {
  const s = await setup(t, 2);
  const h = heldModules();
  const fake = busFor(s, { modules: h.modules });
  const first = heldJob(fake, s.dir);
  await turn();
  fake.kill(first);
  const result = await s.go({}, { events: fake.bus });
  assert.deepEqual(result.details.task, { taskId: "t2", joined: false });
  // `find`'s input of a stopping job is not the running task's: nothing is stopped.
  assert.equal(fake.actions().includes("cancel"), false);
  assert.deepEqual(result.details.notices, []);
  const queued = fake.jobs[1];
  assert.ok(queued !== undefined);
  assert.equal(queued.queuedAfter, first);
  assert.equal(queued.started, false);
  assert.equal(fake.runs(), 1);
  h.release(first, { status: "cancelled", result: "stopped" });
  assert.equal((await queued.settled).status, "completed");
  assert.equal((await s.meta()).reformat.state, "done");
});

// specs/web-fetch.md#reformat-task: a killed task stops within the stop grace.
test("kill: an aborted signal stops the completions, leaves interrupted within 1000 ms and settles cancelled; a second call resumes", async (t) => {
  let hang = true;
  const s = await setup(t, 2, (prompt) => (hang ? { hang: true } : emphasis(prompt)));
  const fake = busFor(s);
  await s.go({}, { events: fake.bus });
  await until(async () => (await s.meta()).reformat?.state === "running");
  const job = fake.jobs[0];
  assert.ok(job !== undefined);
  const killedAt = fake.kill(job);
  const settled = await job.settled;
  assert.ok(job.settledAt - killedAt <= 1000);
  assert.equal(settled.status, "cancelled");
  assert.match(
    settled.result,
    /cancelled \(killed with Task kill\): 0 of 2 chunks settled, 2 pending\./,
  );
  assert.equal((await s.meta()).reformat.state, "interrupted");
  hang = false;
  await s.go({}, { events: fake.bus });
  await fake.jobs[1]?.settled;
  assert.equal((await s.meta()).reformat.state, "done");
});

// specs/web-fetch.md#reuse: a refused `register`, an unexpected `probe` and a `register` warning.
for (const [name, answer, check] of [
  [
    "a refused register",
    { register: () => ({ ok: false, error: "task registry is not live: the session has ended" }) },
    "WebFetch: cannot register the reformat task: task registry is not live: the session has ended",
  ],
  [
    "a probe of another api",
    { probe: () => ({ ok: true, api: 1 }) },
    "WebFetch: cannot register the reformat task: unexpected probe answer",
  ],
  [
    "a probe without ready",
    { probe: () => ({ ok: true, api: 2, workers: true }) },
    "WebFetch: cannot register the reformat task: unexpected probe answer",
  ],
] as const) {
  test(`register: ${name} is the tool error, with no completion and no reformat written`, async (t) => {
    const s = await setup(t, 1);
    const fake = busFor(s, { answer });
    await assert.rejects(s.go({}, { events: fake.bus }), { message: check });
    assert.equal(s.stub.prompts.length, 0);
    assert.equal((await s.meta()).reformat, null);
  });
}

test("register: a warning adds its notice", async (t) => {
  const s = await setup(t, 1);
  const fake = busFor(s, {
    answer: {
      register: () => ({
        ok: true,
        taskId: "t9",
        joined: false,
        warning: "toolCallId names no tool execution of the session",
      }),
    },
  });
  const result = await s.go({}, { events: fake.bus });
  assert.ok(
    result.details.notices.includes(
      "Reformat task registered with a warning: toolCallId names no tool execution of the session",
    ),
  );
});

// specs/web-fetch.md#reuse: case 1, and `fetch` emits nothing.
test("reuse: a done entry of the same model emits no register; action fetch emits nothing", async (t) => {
  const s = await setup(t, 1);
  await s.go();
  await s.instance.idle();
  const fake = busFor(s);
  const again = await s.go({}, { events: fake.bus });
  assert.equal(again.details.task, null);
  assert.deepEqual(fake.actions(), ["probe"]);
  const quiet = busFor(s);
  await s.go({ action: "fetch" }, { events: quiet.bus });
  assert.deepEqual(quiet.actions(), []);
});

// specs/web-fetch.md#completion: each completion looks its model up in the controller's registry.
test("model: completions use the controller's registry; a missing model and a throwing one are model error, and a retry sends only those", async (t) => {
  const s = await setup(t, 3);
  let attempt = 0;
  const controller = stubRegistry((prompt) => {
    if (attempt === 0 && chunkOf(prompt) === 1) return { throws: true };
    return emphasis(prompt);
  }, MODELS);
  const fake = taskBus({ registry: controller.registry });
  await s.go({}, { events: fake.bus });
  await fake.jobs[0]?.settled;
  assert.equal(s.stub.finds.length, 0);
  assert.deepEqual((await s.meta()).reformat.kept, { "model error": 1 });
  const missing = taskBus({ registry: stubRegistry(emphasis, []).registry });
  const meta = await s.meta();
  meta.reformat.state = "interrupted";
  await writeFile(join(s.dir, "meta.json"), JSON.stringify(meta));
  attempt = 1;
  await s.go({}, { events: missing.bus });
  await missing.jobs[0]?.settled;
  assert.deepEqual((await s.meta()).reformat.kept, { "model error": 1 });
  const sent = controller.prompts.length;
  const retry = taskBus({ registry: controller.registry });
  await s.go({}, { events: retry.bus });
  await retry.jobs[0]?.settled;
  assert.deepEqual(controller.prompts.slice(sent), [block(1)]);
  assert.equal((await s.meta()).reformat.state, "done");
});

// specs/web-fetch.md#chunks: at most 4 completions per extension instance, and no cap on chunks.
test("places: at most 4 completions at once over 9 chunks and over two tasks; 33 chunks all sent", async (t) => {
  const slow = async (prompt: string): Promise<StubReply> => {
    await sleep(20);
    return emphasis(prompt);
  };
  const shared: ReformatInstance = createReformatInstance();
  const a = await setup(t, 9, slow);
  const b = await setup(t, 5, slow);
  await Promise.all([a.go({}, { instance: shared }), b.go({}, { instance: shared })]);
  await shared.idle();
  assert.equal(Math.max(a.stub.load.most, b.stub.load.most) <= 4, true);
  assert.equal(a.stub.load.most + b.stub.load.most >= 4, true);
  const big = await setup(t, 33);
  await big.go();
  await big.instance.idle();
  assert.equal(big.stub.prompts.length, 33);
  assert.equal((await big.meta()).reformat.reformatted, 33);
});

// specs/web-fetch.md#completion: the `chunk` limit.
test("a model that never answers: every chunk timed out at the chunk limit", async (t) => {
  const s = await setup(t, 3, () => ({ hang: true }));
  await s.go({}, { limits: { chunk: 100 } });
  await s.instance.idle();
  const meta = await s.meta();
  assert.equal(meta.reformat.state, "done");
  assert.deepEqual(meta.reformat.kept, { "timed out": 3 });
  assert.equal(meta.contentModel, null);
});

// specs/web-fetch.md#reuse: another process's running task, and an orphaned one.
test("other processes: a recent running state gives the notice and no register; an orphaned one is resumed", async (t) => {
  const s = await setup(t, 1);
  const meta = await s.meta();
  // Updated a second ago: recent for the default `orphan`, orphaned for one of 500 ms.
  const now = new Date(Date.now() - 1000).toISOString();
  meta.reformat = {
    model: "stub/fast",
    sourceSha256: meta.extractedSha256,
    state: "running",
    startedAt: now,
    progressAt: now,
    updatedAt: now,
    finishedAt: null,
    report: null,
    chunks: 1,
    pending: 1,
    reformatted: 0,
    kept: {},
    parts: [{ result: "pending", length: block(0).length }],
  };
  await writeFile(join(s.dir, "meta.json"), JSON.stringify(meta));
  const fake = busFor(s);
  const busy = await s.go({}, { events: fake.bus });
  assert.ok(
    busy.details.notices.includes(
      "Reformat by stub/fast is running in another process; not started.",
    ),
  );
  assert.deepEqual(fake.actions(), ["probe", "find"]);
  // The call and the task's start check both judge by the seam's `orphan`.
  const resumed = await s.go({}, { events: fake.bus, limits: { orphan: 500 } });
  assert.deepEqual(resumed.details.task, { taskId: "t1", joined: false });
  await fake.jobs[0]?.settled;
  assert.equal((await s.meta()).reformat.state, "done");
});

// specs/web-fetch.md#registration: the removed parameters and the action.
test("registration: reformat and wait are refused with any value before the URL checks, reformat first", async (t) => {
  const cwd = await tempDir(t);
  for (const value of [true, false, "yes", null]) {
    await assert.rejects(call(cwd, { url: "not a url", reformat: value }), {
      message: 'WebFetch: reformat was removed; pass action: "reformat"',
    });
    await assert.rejects(call(cwd, { url: "not a url", wait: value }), {
      message: "WebFetch: wait was removed; follow the task with the Task tool",
    });
  }
  await assert.rejects(call(cwd, { url: "not a url", reformat: 1, wait: 1 }), {
    message: 'WebFetch: reformat was removed; pass action: "reformat"',
  });
  await assert.rejects(call(cwd, { url: "not a url", action: "other" }), {
    message: 'WebFetch: action must be "fetch" or "reformat"',
  });
});

// specs/web-fetch.md#timeout-and-cap: a stalled `reformat` stage does not fail the call.
test("timeout-and-cap: a stalled reformat stage serves the entry with the skip notice and no task, whatever the timeout", async (t) => {
  const s = await setup(t, 1);
  const start = performance.now();
  const result = await s.go({ timeout: 3600 }, { stall: "reformat", limits: { deadline: 300 } });
  assert.ok(performance.now() - start <= 300 + 1000);
  assert.equal(result.details.task, null);
  assert.ok(
    result.details.notices.some((notice) =>
      /^Reformat skipped: timed out in reformat after \d+\.\d s\.$/.test(notice),
    ),
  );
  assert.equal(s.stub.prompts.length, 0);
});

// specs/web-fetch.md#timeout-and-cap, specs/web-fetch.md#entry-lock: a task the decision registered is
// reported even when the deadline passes while the decision hold is released.
test("timeout-and-cap: a deadline that passes while the decision hold ends reports the registered task", async (t) => {
  const s = await setup(t, 1);
  const fake = busFor(s);
  const deadline = 1000;
  const lock = join(s.dir, ".lock");
  let registered = false;
  const emit = fake.bus.emit.bind(fake.bus);
  const bus = {
    emit(channel: string, data: unknown): void {
      emit(channel, data);
      if ((data as { action?: unknown }).action === "register") registered = true;
    },
  };
  const realUnlink = fsp.unlink;
  let start = 0;
  let delayed = false;
  mock.method(fsp, "unlink", async (path: string) => {
    // The decision hold's release: its removal of `.lock` lands only after the deadline.
    if (registered && !delayed && path === lock) {
      delayed = true;
      await sleep(Math.max(0, start + deadline + 100 - performance.now()));
    }
    return realUnlink(path);
  });
  syncBuiltinESMExports();
  t.after(() => {
    mock.restoreAll();
    syncBuiltinESMExports();
  });
  start = performance.now();
  const result = await s.go({}, { events: bus, limits: { deadline } });
  assert.equal(delayed, true, "the decision hold's release was delayed past the deadline");
  assert.deepEqual(result.details.task, { taskId: "t1", joined: false });
  assert.equal(
    result.details.notices.some((notice) => notice.startsWith("Reformat skipped")),
    false,
  );
  assert.equal((await fake.jobs[0]?.settled)?.status, "completed");
});

// specs/web-fetch.md#stale-copy, specs/web-fetch.md#reformat-model: a timed-out refetch starts no task.
test("stale: a refetch that timed out serves the stale copy and starts no task", async (t) => {
  const s = await setup(t, 1);
  const before = await s.meta();
  const result = await s.go({ refresh: true }, { stall: "body", limits: { deadline: 300 } });
  assert.equal(result.details.status, "stale");
  assert.ok(result.details.notices.some((notice) => notice.startsWith("Refetch failed (")));
  assert.ok(result.details.notices.includes("Reformat skipped: the fetch timed out."));
  assert.equal(result.details.task, null);
  assert.equal(s.stub.prompts.length, 0);
  assert.deepEqual((await s.meta()).reformat, before.reformat);
});

// specs/web-fetch.md#entry-layout, specs/web-fetch.md#reuse: an older object without `state` is `done`.
test("legacy: a reformat object without state reads as done and is reused with no register", async (t) => {
  const s = await setup(t, 1);
  await s.go();
  await s.instance.idle();
  const meta = await s.meta();
  delete meta.reformat.state;
  await writeFile(join(s.dir, "meta.json"), JSON.stringify(meta));
  const fake = busFor(s);
  const again = await s.go({}, { events: fake.bus });
  assert.equal(again.details.task, null);
  assert.deepEqual(fake.actions(), ["probe"]);
  assert.equal(line(again, "Reformat: "), "Reformat: stub/fast: 1 of 1 chunks reformatted");
});

// specs/web-fetch.md#kept-chunks, specs/web-fetch.md#reuse: an older `chunk limit` part is `timed out`.
test("legacy: a part with result chunk limit is read as timed out, so only its chunk is sent again", async (t) => {
  const s = await setup(t, 2);
  await s.go();
  await s.instance.idle();
  const meta = await s.meta();
  await rm(join(s.dir, "reformat", "1.json"));
  meta.reformat.parts[1] = { result: "chunk limit", length: block(1).length };
  meta.reformat.kept = { "chunk limit": 1 };
  meta.reformat.reformatted = 1;
  delete meta.reformat.state;
  await writeFile(join(s.dir, "meta.json"), JSON.stringify(meta));
  const shown = await s.go({ action: "fetch" });
  assert.equal(
    line(shown, "Reformat: "),
    "Reformat: stub/fast: 1 of 2 chunks reformatted; 1 kept: timed out 1",
  );
  const sent = s.stub.prompts.length;
  await s.go();
  await s.instance.idle();
  assert.deepEqual(s.stub.prompts.slice(sent), [block(1)]);
  const after = await s.meta();
  assert.equal(after.reformat.state, "done");
  assert.equal(after.reformat.reformatted, 2);
});

const WORKERS_NOTICE = "Reformat runs in this process: pi-dent job workers are not available.";

// specs/web-fetch.md#reuse: a pending worker check is awaited before the decision.
test("workers: pending, the call awaits ready and registers when it fulfils with true", async (t) => {
  const s = await setup(t, 1);
  const fake = busFor(s, { workers: "pending" });
  const pending = s.go({}, { events: fake.bus });
  await until(async () => fake.actions().includes("probe"));
  await turn();
  assert.deepEqual(fake.actions(), ["probe"]);
  fake.ready(true);
  const result = await pending;
  assert.deepEqual(result.details.task, { taskId: "t1", joined: false });
  assert.equal(result.details.notices.includes(WORKERS_NOTICE), false);
  assert.equal((await fake.jobs[0]?.settled)?.status, "completed");
});

// specs/web-fetch.md#reuse: workers false, whether pending first or at once, is standalone with the notice.
for (const workers of ["pending", false] as const) {
  test(`workers: ${String(workers)} then false runs the task in this process with the workers notice`, async (t) => {
    const gates = gated();
    const s = await setup(t, 1, gates.reply);
    const fake = busFor(s, { workers });
    const pending = s.go({}, { events: fake.bus });
    if (workers === "pending") {
      await until(async () => fake.actions().includes("probe"));
      fake.ready(false);
    }
    const result = await pending;
    assert.deepEqual(result.details.task, { taskId: null, joined: false });
    assert.ok(result.details.notices.includes(WORKERS_NOTICE));
    // A call joining that task gets the notice too.
    const joined = await s.go({}, { events: fake.bus });
    assert.deepEqual(joined.details.task, { taskId: null, joined: true });
    assert.ok(joined.details.notices.includes(WORKERS_NOTICE));
    assert.deepEqual(fake.actions(), ["probe", "probe"]);
    gates.open(0);
    await s.instance.idle();
    assert.equal((await s.meta()).reformat.state, "done");
  });
}

// specs/web-fetch.md#reuse, case 4: a standalone task of this process is joined even when workers are true.
test("workers: a standalone task of the process is joined, with no register, while workers is true", async (t) => {
  const gates = gated();
  const s = await setup(t, 1, gates.reply);
  await s.go();
  const fake = busFor(s);
  const joined = await s.go({}, { events: fake.bus });
  assert.deepEqual(joined.details.task, { taskId: null, joined: true });
  assert.equal(fake.actions().includes("register"), false);
  assert.equal(joined.details.notices.includes(WORKERS_NOTICE), false);
  gates.open(0);
  await s.instance.idle();
  assert.equal(s.stub.prompts.length, 1);
});

/** A holder record of `.lock` or `.lock.break` held by the job `jobId`. */
const jobRecord = (jobId: string): string =>
  JSON.stringify({
    pid: 1,
    thread: 1,
    job: jobId,
    token: randomUUID(),
    takenAt: new Date().toISOString(),
  });

// specs/web-fetch.md#reformat-task, specs/web-fetch.md#entry-lock: the onEnd handler.
test("termination: onEnd breaks the job's .lock and .lock.break before it returns, writes nothing while a job of the key is live, then records interrupted", async (t) => {
  const s = await setup(t, 2, () => ({ hang: true }));
  const warnings: string[] = [];
  const fake = busFor(s);
  await s.go({}, { events: fake.bus, notify: (message) => warnings.push(message) });
  await until(async () => (await s.meta()).reformat?.state === "running");
  const job = fake.jobs[0];
  assert.ok(job !== undefined);
  const jobId = (job.input as { jobId: string }).jobId;
  const lock = join(s.dir, ".lock");
  const breaking = join(s.dir, ".lock.break");
  const onEnd = fake.requests.find((request) => request.action === "register")?.onEnd as (
    end: unknown,
  ) => Promise<void>;
  // While the job is live, the handler breaks its `.lock.break` before it returns, and writes nothing.
  await writeFile(breaking, jobRecord(jobId));
  const live = onEnd({ status: "cancelled", result: "early", started: true, terminated: true });
  assert.equal(existsSync(breaking), false);
  await live;
  assert.equal((await s.meta()).reformat.state, "running");
  // For a job that never started, it breaks its `.lock` before it returns, and takes no hold.
  await writeFile(lock, jobRecord(jobId));
  const never = onEnd({ status: "cancelled", result: "early", started: false, terminated: false });
  assert.equal(existsSync(lock), false);
  await never;
  assert.equal((await s.meta()).reformat.state, "running");
  // Its worker is terminated with a fresh `.lock` of its jobId left: broken at once, well within `lockLease`.
  await writeFile(lock, jobRecord(jobId));
  const start = performance.now();
  fake.terminate(job);
  const ended = await job.ended;
  assert.ok(performance.now() - start < 2000);
  assert.equal(ended.terminated, true);
  assert.equal(await exists(lock), false);
  const meta = await s.meta();
  assert.equal(meta.reformat.state, "interrupted");
  assert.equal(meta.reformat.report, ended.result);
  assert.match(meta.reformat.finishedAt, /^\d{4}-/);
  assert.deepEqual(warnings, []);
  await fake.reap(job);
});

// specs/web-fetch.md#reformat-task: only what onEnd does before it returns comes before the start of
// a job queued behind it; it breaks the job's locks in that part.
test("termination: a job queued behind a terminated job finds neither of its .lock and .lock.break at its start", async (t) => {
  const s = await setup(t, 2);
  const lock = join(s.dir, ".lock");
  const breaking = join(s.dir, ".lock.break");
  const PROBE = "file:///fake/probe-job.ts";
  let seen: { breaking: boolean; lock: boolean } | undefined;
  const modules: Record<string, JobModule> = {
    // A worker that never sees its abort, and that this thread need not stop: it does nothing.
    [JOB_MODULE]: { run: () => new Promise(() => {}) },
    [PROBE]: {
      run: () => {
        seen = { breaking: existsSync(breaking), lock: existsSync(lock) };
        return { status: "completed", result: "probed" };
      },
    },
  };
  const fake = busFor(s, { modules });
  await s.go({}, { events: fake.bus, notify: () => {} });
  const job = fake.jobs[0];
  assert.ok(job !== undefined);
  await flushUntil(() => job.started);
  const jobId = (job.input as { jobId: string }).jobId;
  // The job is stopping, a job of its key is queued behind it, and its worker left both files.
  await writeFile(breaking, jobRecord(jobId));
  await writeFile(lock, jobRecord(jobId));
  fake.kill(job);
  fake.bus.emit(CHANNEL, {
    action: "register",
    extension: EXTENSION,
    label: "probe",
    key: job.key,
    module: PROBE,
    input: {},
  });
  const queued = fake.jobs[1];
  assert.equal(queued?.queuedAfter, job);
  fake.terminate(job);
  await queued.ended;
  assert.deepEqual(seen, { breaking: false, lock: false });
  await job.ended;
});

// specs/web-fetch.md#reformat-task: onEnd of a job cancelled at the session's end can follow this
// extension's session_shutdown, and can be waiting when it runs: from then, it rejects with what it
// reports instead of using the call's notify.
for (const order of ["this extension's handler first", "pi-dent's handler first"]) {
  test(`termination: at the session's end, ${order}, onEnd rejects with its write failure and sends nothing through notify`, async (t) => {
    const s = await setup(t, 1, () => ({ hang: true }));
    const warnings: string[] = [];
    const fake = busFor(s);
    const limits = { lockRefresh: 50, lockLease: 200, stop: 100 };
    await s.go({}, { events: fake.bus, notify: (message) => warnings.push(message), limits });
    await until(async () => (await s.meta()).reformat?.state === "running");
    const job = fake.jobs[0];
    assert.ok(job !== undefined);
    const lock = join(s.dir, ".lock");
    // Another process holds `.lock` and keeps renewing it: the handler's write fails.
    await writeFile(lock, jobRecord("another job"), { flag: "wx" });
    const renew = setInterval(() => {
      const now = new Date();
      void utimes(lock, now, now).catch(() => {});
    }, 20);
    t.after(() => clearInterval(renew));
    if (order === "pi-dent's handler first") {
      await fake.endSession();
      await s.instance.shutdown();
    } else {
      await s.instance.shutdown();
      await fake.endSession();
    }
    await job.ended;
    clearInterval(renew);
    const holder = JSON.parse(await readFile(lock, "utf8"));
    assert.deepEqual(warnings, []);
    assert.deepEqual(
      fake.endErrors.map((error) => (error instanceof Error ? error.message : error)),
      [
        `Cannot record the interrupted state in ${join(s.dir, "meta.json")}: the lock ${lock} is held by process ${holder.pid}, thread ${holder.thread}, since ${holder.takenAt}.`,
      ],
    );
    assert.equal((await s.meta()).reformat.state, "running");
    await rm(lock);
    await fake.reap(job);
  });
}

// specs/web-fetch.md#reformat-task, specs/web-fetch.md#entry-lock: the onEnd write whose wait ends
// reports the held-lock reason.
test("termination: an onEnd write whose wait ends sends the held-lock reason through notify", async (t) => {
  const s = await setup(t, 1, () => ({ hang: true }));
  const warnings: string[] = [];
  const fake = busFor(s);
  const limits = { lockRefresh: 50, lockLease: 200 };
  await s.go({}, { events: fake.bus, notify: (message) => warnings.push(message), limits });
  await until(async () => (await s.meta()).reformat?.state === "running");
  const job = fake.jobs[0];
  assert.ok(job !== undefined);
  const lock = join(s.dir, ".lock");
  // Another process holds `.lock` and keeps renewing it.
  await writeFile(lock, jobRecord("another job"), { flag: "wx" });
  const renew = setInterval(() => {
    const now = new Date();
    void utimes(lock, now, now).catch(() => {});
  }, 20);
  t.after(() => clearInterval(renew));
  fake.terminate(job);
  await job.ended;
  clearInterval(renew);
  const holder = JSON.parse(await readFile(lock, "utf8"));
  assert.deepEqual(warnings, [
    `pi-dent-web-fetch: Cannot record the interrupted state in ${join(s.dir, "meta.json")}: the lock ${lock} is held by process ${holder.pid}, thread ${holder.thread}, since ${holder.takenAt}.`,
  ]);
  assert.equal((await s.meta()).reformat.state, "running");
  await rm(lock);
  await fake.reap(job);
});

// specs/web-fetch.md#reformat-task: a job that could not start leaves the entry unchanged and is reported.
test("termination: a job that could not start sends its notify warning and leaves the entry unchanged", async (t) => {
  const s = await setup(t, 1);
  const warnings: string[] = [];
  const fake = busFor(s, { modules: { [JOB_MODULE]: {} as JobModule } });
  await s.go({}, { events: fake.bus, notify: (message) => warnings.push(message) });
  const ended = await fake.jobs[0]?.ended;
  assert.equal(ended?.started, false);
  assert.deepEqual(warnings, [
    "pi-dent-web-fetch: Extension task could not start: the module exports no run function",
  ]);
  assert.equal((await s.meta()).reformat, null);
});

// specs/web-fetch.md#reformat-task: with no UI, onEnd rejects with what it would have sent through notify.
test("termination: with no UI, onEnd of a job that could not start rejects with its text", async (t) => {
  const s = await setup(t, 1);
  const fake = busFor(s, { modules: { [JOB_MODULE]: {} as JobModule } });
  await s.go({}, { events: fake.bus });
  const ended = await fake.jobs[0]?.ended;
  assert.equal(ended?.started, false);
  assert.deepEqual(
    fake.endErrors.map((error) => (error instanceof Error ? error.message : error)),
    ["Extension task could not start: the module exports no run function"],
  );
  assert.equal((await s.meta()).reformat, null);
});

// specs/web-fetch.md#reuse: unexpected `find` and `cancel` answers, each the tool error with no register.
const OLD_JOB = { jobId: "j0", model: "stub/fast", sourceSha256: "old", budget: 900_000 };
for (const [name, answer, reason] of [
  ["a refused find", { find: () => ({ ok: false, error: "find failed" }) }, "find failed"],
  [
    "a find of another shape",
    { find: () => ({ ok: true, live: "yes" }) },
    "unexpected find answer",
  ],
  [
    "a find whose input is not a job input",
    { find: () => ({ ok: true, live: true, stopping: false, input: 7 }) },
    "unexpected find answer",
  ],
  [
    "a refused cancel",
    {
      find: () => ({ ok: true, live: true, stopping: false, input: OLD_JOB }),
      cancel: () => ({ ok: false, error: "cancel failed" }),
    },
    "cancel failed",
  ],
  [
    "a cancel of another shape",
    {
      find: () => ({ ok: true, live: true, stopping: false, input: OLD_JOB }),
      cancel: () => ({ ok: true }),
    },
    "unexpected cancel answer",
  ],
  [
    "a cancel that cancelled nothing",
    {
      find: () => ({ ok: true, live: true, stopping: false, input: OLD_JOB }),
      cancel: () => ({ ok: true, cancelled: false }),
    },
    "unexpected cancel answer",
  ],
] as const) {
  test(`unexpected answers: ${name} is the tool error, with no register`, async (t) => {
    const s = await setup(t, 1);
    const fake = busFor(s, { answer });
    await assert.rejects(s.go({}, { events: fake.bus }), {
      message: `WebFetch: cannot register the reformat task: ${reason}`,
    });
    assert.equal(fake.actions().includes("register"), false);
    assert.equal(s.stub.prompts.length, 0);
  });
}

// specs/web-fetch.md#reuse: in a call with action fetch, an unexpected find answer is a notice and no job.
test("unexpected answers: a fetch call's refused find adds its notice and reports no job", async (t) => {
  const s = await setup(t, 1);
  const meta = await s.meta();
  const now = new Date(Date.now() - 1000).toISOString();
  meta.reformat = {
    model: "stub/fast",
    sourceSha256: meta.extractedSha256,
    state: "running",
    pid: process.pid,
    startedAt: now,
    progressAt: now,
    updatedAt: now,
    finishedAt: null,
    report: null,
    chunks: 1,
    pending: 1,
    reformatted: 0,
    kept: {},
    parts: [{ result: "pending", length: block(0).length }],
  };
  await writeFile(join(s.dir, "meta.json"), JSON.stringify(meta));
  const fake = busFor(s, { answer: { find: () => ({ ok: false, error: "find failed" }) } });
  const shown = await s.go({ action: "fetch" }, { events: fake.bus });
  assert.ok(
    shown.details.notices.includes("Cannot ask pi-dent for the reformat task: find failed."),
  );
  // No job: a running state of this process's pid is orphaned, so interrupted.
  assert.equal(
    line(shown, "Reformat: "),
    "Reformat: stub/fast: interrupted, 0 of 1 chunks settled",
  );
  assert.deepEqual(fake.actions(), ["find"]);
});
