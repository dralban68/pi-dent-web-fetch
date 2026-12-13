/**
 * Job module tests (specs/web-fetch.md#tests): `run(input, controller)` of `lib/reformat-job.ts`
 * called in the test's thread with a job input and a fake controller: the start check, the
 * completions, progress and settlement, and the stop bound of the last write.
 */

import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { writeFileSync } from "node:fs";
import { mkdir, readFile, readdir, rm, unlink, writeFile } from "node:fs/promises";
import fsp from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { join } from "node:path";
import { mock, test, type TestContext } from "node:test";
import { threadId } from "node:worker_threads";

import {
  entryPaths,
  sha256,
  writeEntryFiles,
  type EntryPaths,
  type Meta,
  type ReformatMeta,
} from "../lib/cache.ts";
import type { CacheLocation } from "../lib/location.ts";
import {
  REPLACED_CAUSE,
  run,
  type Complete,
  type CompletionOptions,
  type CompletionRequest,
  type JobInput,
  type JobOutcome,
  type ProgressUpdate,
} from "../lib/reformat-job.ts";
import { SYSTEM_PROMPT } from "../lib/reformat.ts";
import { tempDir } from "./helpers.ts";

const CANONICAL = "http://127.0.0.1/doc";
/** Blocks of 54 characters, a chunk each under a budget of 80 (`maxTokens` 40). */
const block = (index: number): string => `p${index} ${"x".repeat(50)}`;
const extraction = (count: number): string =>
  `${Array.from({ length: count }, (_, index) => block(index)).join("\n\n")}\n`;
const chunkOf = (prompt: string): number => Number(/^p(\d+) /.exec(prompt)?.[1] ?? -1);

function fixture(extracted: string, reformat: ReformatMeta | null = null): Meta {
  return {
    url: CANONICAL,
    canonicalUrl: CANONICAL,
    finalUrl: CANONICAL,
    fetchedAt: "2025-01-01T00:00:00.000Z",
    status: 200,
    contentType: "text/markdown",
    etag: null,
    lastModified: null,
    title: null,
    bytes: extracted.length,
    fileName: null,
    fileBytes: null,
    extractedSha256: sha256(extracted),
    contentModel: null,
    reformat,
  };
}

interface Entry {
  readonly paths: EntryPaths;
  readonly location: CacheLocation;
  readonly lock: string;
  readonly meta: () => Promise<Meta>;
  readonly metaText: () => Promise<string>;
  readonly input: (overrides?: Partial<JobInput>) => JobInput;
}

/** An entry of `count` chunks written as a fetch does, and the job input of a task for it. */
async function entry(t: TestContext, count: number): Promise<Entry> {
  const cwd = await tempDir(t);
  const location: CacheLocation = { dir: join(cwd, "store"), owned: true };
  const paths = entryPaths(cwd, location.dir, CANONICAL);
  const extracted = extraction(count);
  await writeEntryFiles(location, paths, {
    extracted,
    content: extracted,
    meta: fixture(extracted),
  });
  const metaText = () => readFile(paths.meta, "utf8");
  return {
    paths,
    location,
    lock: join(paths.dir, ".lock"),
    meta: async () => JSON.parse(await metaText()),
    metaText,
    input: (overrides = {}) => ({
      jobId: randomUUID(),
      entry: paths.dir,
      canonicalUrl: CANONICAL,
      model: "stub/fast",
      provider: "stub",
      id: "fast",
      maxTokens: 40,
      reasoning: null,
      budget: 60_000,
      sourceSha256: sha256(extracted),
      pid: 4242,
      limits: {
        chunk: 5000,
        heartbeat: 60_000,
        stop: 700,
        orphan: 90_000,
        lockRefresh: 1000,
        lockLease: 10_000,
      },
      ...overrides,
    }),
  };
}

/** A fake controller: `answer` per completion; records progress and every `complete` call. */
function controller(
  answer: (
    prompt: string,
    options: CompletionOptions,
  ) => Promise<{ stopReason: string; text: string }>,
  signal: AbortSignal = new AbortController().signal,
) {
  const progress: ProgressUpdate[] = [];
  const calls: [CompletionRequest, CompletionOptions][] = [];
  const complete: Complete = (request, options) => {
    calls.push([request, options]);
    return answer(request.context.messages[0]?.content ?? "", options);
  };
  return {
    controller: { signal, progress: (u: ProgressUpdate) => progress.push(u), complete },
    progress,
    calls,
  };
}

const emphasis = async (prompt: string) => ({ stopReason: "stop", text: `_${prompt}_` });
/** A completion that ends only by its signal, rejecting with `aborted` as pi-dent's does. */
const hang = (_prompt: string, options: CompletionOptions) =>
  new Promise<never>((_resolve, reject) => {
    options.signal.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
  });

/** A `running` reformat of another task, updated `ago` ms before now. */
function running(sourceSha256: string, pid: number | null, ago: number): ReformatMeta {
  const at = new Date(Date.now() - ago).toISOString();
  return {
    model: "stub/other",
    sourceSha256,
    state: "running",
    pid,
    startedAt: at,
    progressAt: at,
    updatedAt: at,
    finishedAt: null,
    report: null,
    chunks: 1,
    pending: 1,
    reformatted: 0,
    kept: {},
    parts: [{ result: "pending", length: block(0).length }],
  };
}

/** Rewrites the entry's `meta.json` with `reformat`, as another writer would. */
async function setReformat(e: Entry, reformat: ReformatMeta | null): Promise<void> {
  await writeFile(e.paths.meta, JSON.stringify({ ...(await e.meta()), reformat }));
}

/** A holder record of another process. */
const FOREIGN = JSON.stringify({
  pid: 999_999,
  thread: 3,
  job: null,
  token: "other",
  takenAt: "2025-01-01T00:00:00.000Z",
});
const HELD = (lock: string) =>
  `the lock ${lock} is held by process 999999, thread 3, since 2025-01-01T00:00:00.000Z`;

/** Waits until `check` holds, turning the event loop over. */
async function until(check: () => boolean): Promise<void> {
  for (let turn = 0; turn < 10_000; turn += 1) {
    if (check()) return;
    await new Promise((next) => setTimeout(next, 1));
  }
  throw new Error("the condition was not met in time");
}

// specs/web-fetch.md#reformat-task, specs/web-fetch.md#reformat-progress, specs/web-fetch.md#completion.
test("run reformats every chunk through the controller, reports progress, and settles completed", async (t) => {
  const e = await entry(t, 2);
  const fake = controller(emphasis);
  const input = e.input({ reasoning: "high", limits: { ...e.input().limits, chunk: 1234 } });
  const outcome = await run(input, fake.controller);
  assert.deepEqual(outcome, {
    status: "completed",
    result: `Reformat of ${CANONICAL} finished: stub/fast: 2 of 2 chunks reformatted. Read ${e.paths.content}.`,
  });
  const meta = await e.meta();
  assert.equal(meta.reformat?.state, "done");
  assert.equal(meta.reformat?.pid, 4242);
  assert.equal(meta.reformat?.report, outcome.result);
  assert.equal(meta.contentModel, "stub/fast");
  assert.equal(await readFile(e.paths.content, "utf8"), `_${block(0)}_\n\n_${block(1)}_\n`);
  assert.deepEqual(
    fake.calls.map(([request]) => [request.provider, request.id, request.options]),
    [
      ["stub", "fast", { maxTokens: 40, reasoning: "high" }],
      ["stub", "fast", { maxTokens: 40, reasoning: "high" }],
    ],
  );
  for (const [request, options] of fake.calls) {
    assert.equal(request.context.systemPrompt, SYSTEM_PROMPT);
    assert.equal(options.timeout, 1234);
    assert.equal(options.signal.aborted, true, "the signal fires when the task ends");
  }
  assert.deepEqual(fake.progress[0], { counts: { total: 2, reformatted: 0, pending: 2 } });
  assert.deepEqual(
    fake.progress.slice(1).map((update) => update.line),
    ["chunk 1 of 2: reformatted", "chunk 2 of 2: reformatted"],
  );
  assert.deepEqual(fake.progress.at(-1)?.counts, { total: 2, reformatted: 2, pending: 0 });
});

// specs/web-fetch.md#kept-chunks: rejections map to their reasons; neither gets a chunk file.
test("run keeps a chunk rejected with timed out as timed out and one rejected otherwise as model error", async (t) => {
  const e = await entry(t, 3);
  const fake = controller(async (prompt) => {
    if (chunkOf(prompt) === 0) throw new Error("timed out after 5000 ms");
    if (chunkOf(prompt) === 1) throw new Error("credentials failed: no key");
    return emphasis(prompt);
  });
  const outcome = await run(e.input(), fake.controller);
  assert.equal(outcome.status, "completed");
  const meta = await e.meta();
  assert.deepEqual(meta.reformat?.kept, { "timed out": 1, "model error": 1 });
  assert.deepEqual(await readdir(e.paths.chunks), ["2.json"]);
  assert.deepEqual(fake.progress.at(-1)?.counts, {
    total: 3,
    reformatted: 1,
    pending: 0,
    "timed out": 1,
    "model error": 1,
  });
});

// specs/web-fetch.md#reformat-task: the start check writes nothing and settles at once.
test("start check: an entry whose extraction changed settles cancelled as replaced, writing nothing", async (t) => {
  const e = await entry(t, 1);
  const before = await e.metaText();
  const fake = controller(emphasis);
  const outcome = await run(
    e.input({ sourceSha256: sha256("another extraction") }),
    fake.controller,
  );
  assert.deepEqual(outcome, {
    status: "cancelled",
    result: `Reformat of ${CANONICAL} stopped: the entry was replaced by a newer fetch.`,
  });
  assert.equal(await e.metaText(), before);
  assert.equal(fake.calls.length, 0);
  assert.deepEqual(fake.progress, []);
});

test("start check: a missing entry settles cancelled as replaced", async (t) => {
  const e = await entry(t, 1);
  const outcome = await run(
    e.input({ entry: join(e.paths.dir, "gone") }),
    controller(emphasis).controller,
  );
  assert.equal(outcome.status, "cancelled");
  assert.match(outcome.result, /stopped: the entry was replaced by a newer fetch\.$/);
});

test("start check: an entry already reformatted by the model settles completed, writing nothing", async (t) => {
  const e = await entry(t, 1);
  const first = await run(e.input(), controller(emphasis).controller);
  assert.equal(first.status, "completed");
  const before = await e.metaText();
  const fake = controller(emphasis);
  const outcome = await run(e.input(), fake.controller);
  assert.deepEqual(outcome, {
    status: "completed",
    result: `Reformat of ${CANONICAL} finished: stub/fast: 1 of 1 chunks reformatted. Read ${e.paths.content}.`,
  });
  assert.equal(await e.metaText(), before);
  assert.equal(fake.calls.length, 0);
});

test("start check: a running state of another pid updated within orphan settles cancelled, writing nothing", async (t) => {
  const e = await entry(t, 1);
  await setReformat(e, running(sha256(extraction(1)), 4343, 1000));
  const before = await e.metaText();
  const fake = controller(emphasis);
  const outcome = await run(e.input(), fake.controller);
  assert.deepEqual(outcome, {
    status: "cancelled",
    result: `Reformat of ${CANONICAL} not started: a task of stub/other is running in another process.`,
  });
  assert.equal(await e.metaText(), before);
  assert.equal(fake.calls.length, 0);
});

test("start check: a running state of the input's pid, or one older than orphan, is taken over", async (t) => {
  // Updated a second ago: recent for the default `orphan`, orphaned for one of 500 ms.
  for (const [pid, orphan] of [
    [4242, 90_000],
    [4343, 500],
  ] as const) {
    const e = await entry(t, 1);
    await setReformat(e, running(sha256(extraction(1)), pid, 1000));
    const input = e.input();
    const outcome = await run(
      { ...input, limits: { ...input.limits, orphan } },
      controller(emphasis).controller,
    );
    assert.equal(outcome.status, "completed", `pid ${pid}, orphan ${orphan} ms`);
    assert.equal((await e.meta()).reformat?.state, "done");
  }
});

// specs/web-fetch.md#reformat-task (step 2), specs/web-fetch.md#entry-lock: the heartbeat, under
// holds whose record has the input's pid and jobId.
test("heartbeat: meta.json gets a new updatedAt while completions run, under holds of the input's pid and jobId", async (t) => {
  const e = await entry(t, 1);
  const abort = new AbortController();
  const fake = controller(hang, abort.signal);
  const input = e.input({ limits: { ...e.input().limits, heartbeat: 20 } });
  const task = run(input, fake.controller);
  await until(() => fake.calls.length === 1);
  const first = (await e.meta()).reformat?.updatedAt;
  // The heartbeat's holds come and go: `.lock` is read until one is caught.
  let record: Record<string, unknown> | undefined;
  while (record === undefined) {
    const text = await readFile(e.lock, "utf8").catch(() => "");
    // A record caught before it is written in full is read again.
    if (text.endsWith("}")) record = JSON.parse(text);
  }
  assert.deepEqual([record.pid, record.thread, record.job], [4242, threadId, input.jobId]);
  let later = first;
  while (later === first) later = (await e.meta()).reformat?.updatedAt;
  assert.ok(String(later) > String(first));
  assert.equal((await e.meta()).reformat?.state, "running");
  abort.abort(new Error("stop"));
  await task;
});

// specs/web-fetch.md#reformat-task: the cause text of a newer extraction means the entry was replaced.
test("a signal aborted with the replaced cause settles cancelled as replaced", async (t) => {
  const e = await entry(t, 2);
  const abort = new AbortController();
  const fake = controller(hang, abort.signal);
  const task = run(e.input(), fake.controller);
  await until(() => fake.calls.length === 2);
  abort.abort(new Error(REPLACED_CAUSE));
  assert.deepEqual(await task, {
    status: "cancelled",
    result: `Reformat of ${CANONICAL} stopped: the entry was replaced by a newer fetch.`,
  });
});

// specs/web-fetch.md#reformat-task, specs/web-fetch.md#entry-lock: an entry directory removed while
// the task runs reads as replaced.
test("a task whose entry directory was removed settles cancelled as replaced", async (t) => {
  const e = await entry(t, 1);
  let answer: () => void = () => {};
  const gate = new Promise<void>((open) => {
    answer = open;
  });
  const fake = controller(async (prompt) => {
    await gate;
    return emphasis(prompt);
  });
  const task = run(e.input(), fake.controller);
  await until(() => fake.calls.length === 1);
  await rm(e.paths.dir, { recursive: true, force: true });
  answer();
  assert.deepEqual(await task, {
    status: "cancelled",
    result: `Reformat of ${CANONICAL} stopped: the entry was replaced by a newer fetch.`,
  });
});

// specs/web-fetch.md#reformat-task: past the stop bound, the last write fails with the bound as its
// reason while a hold of the task itself still holds the lock.
test("stop bound: a last write behind the task's own hold names the bound, not the task's lock", async (t) => {
  const e = await entry(t, 2);
  const abort = new AbortController();
  const fake = controller(
    (prompt, options) => (chunkOf(prompt) === 0 ? emphasis(prompt) : hang(prompt, options)),
    abort.signal,
  );
  const chunkFile = join(e.paths.chunks, "0.json");
  const realRename = fsp.rename;
  let renamed: Promise<void> = Promise.resolve();
  mock.method(fsp, "rename", (from: string, to: string) => {
    if (to !== chunkFile) return realRename(from, to);
    // Chunk 0's write holds the lock past the stop bound of the abort it sees.
    abort.abort(new Error("killed with Task kill"));
    renamed = new Promise<void>((done) => setTimeout(done, 300)).then(() => realRename(from, to));
    return renamed;
  });
  syncBuiltinESMExports();
  t.after(() => {
    mock.restoreAll();
    syncBuiltinESMExports();
  });
  const outcome = await run(
    e.input({ limits: { ...e.input().limits, stop: 100 } }),
    fake.controller,
  );
  await renamed;
  assert.equal(outcome.status, "cancelled");
  assert.equal(
    outcome.result,
    `Reformat of ${CANONICAL} cancelled (killed with Task kill): 0 of 2 chunks settled, 2 pending. Call WebFetch with action "reformat" again to continue.\nCannot record the interrupted state in ${e.paths.meta}: cannot write the cache entry ${e.paths.dir}: the stop bound of 100 ms passed.`,
  );
});

/**
 * Runs a task whose completions hang until it ends, with `.lock` held by another process from its
 * first completion request, after its first write, and released `releaseAfter` ms after the end
 * (never when undefined); ends it by `how`. Returns the outcome and how long `run` took from the
 * end, the moment its completions' signal aborted.
 */
async function endWithLockHeld(
  t: TestContext,
  how: "abort" | "budget",
  stopMs: number,
  releaseAfter: number | undefined,
): Promise<{ outcome: JobOutcome; took: number; e: Entry }> {
  const e = await entry(t, 2);
  const abort = new AbortController();
  let ended = Number.NaN;
  const fake = controller((prompt, options) => {
    if (fake.calls.length === 1) {
      // In the turn of the request, so before any later hold of the task can take `.lock`.
      writeFileSync(e.lock, FOREIGN, { flag: "wx" });
    }
    options.signal.addEventListener(
      "abort",
      () => {
        if (!Number.isNaN(ended)) return;
        ended = performance.now();
        if (releaseAfter !== undefined) setTimeout(() => void unlink(e.lock), releaseAfter);
      },
      { once: true },
    );
    return hang(prompt, options);
  }, abort.signal);
  t.after(() => unlink(e.lock).catch(() => {}));
  const budget = how === "budget" ? BUDGET_MS : 60_000;
  const input = e.input({ budget, limits: { ...e.input().limits, stop: stopMs } });
  const outcome = run(input, fake.controller);
  if (how === "abort") {
    await until(() => fake.calls.length === 2);
    abort.abort(new Error("killed with Task kill"));
  }
  const settled = await outcome;
  return { outcome: settled, took: performance.now() - ended, e };
}

/** The budget of the `budget` case: far past the task's first write, even under load. */
const BUDGET_MS = 1000;

// specs/web-fetch.md#reformat-task: the stop bound of the last write, after an abort and after the budget.
for (const how of ["abort", "budget"] as const) {
  const first =
    how === "abort"
      ? `Reformat of ${CANONICAL} cancelled (killed with Task kill): 0 of 2 chunks settled, 2 pending. Call WebFetch with action "reformat" again to continue.`
      : `Reformat of ${CANONICAL} stopped at its time limit of ${BUDGET_MS / 1000} s: 0 of 2 chunks settled, 2 pending. Call WebFetch with action "reformat" again to continue.`;
  const status = how === "abort" ? "cancelled" : "completed";

  test(`stop bound (${how}): a last write whose lock is held for less than stop waits and succeeds`, async (t) => {
    const { outcome, took, e } = await endWithLockHeld(t, how, 700, 200);
    assert.deepEqual(outcome, { status, result: first });
    assert.ok(took >= 150, `the last write waited for the lock (${took} ms)`);
    assert.ok(took <= 700, `run returned by stop (${took} ms)`);
    const meta = await e.meta();
    assert.equal(meta.reformat?.state, "interrupted");
    assert.equal(meta.reformat?.report, first);
    assert.equal(meta.reformat?.pending, 2);
  });

  test(`stop bound (${how}): a last write whose lock is held past stop fails with the held-lock reason`, async (t) => {
    const { outcome, took, e } = await endWithLockHeld(t, how, 300, undefined);
    assert.equal(outcome.status, status);
    assert.equal(
      outcome.result,
      `${first}\nCannot record the interrupted state in ${e.paths.meta}: cannot write the cache entry ${e.paths.dir}: ${HELD(e.lock)}.`,
    );
    assert.ok(took <= 300 + 100, `run returned by stop (${took} ms)`);
    assert.equal((await e.meta()).reformat?.state, "running");
  });
}

const FINISHED = (e: Entry) =>
  `Reformat of ${CANONICAL} finished: stub/fast: 2 of 2 chunks reformatted. Read ${e.paths.content}.`;

// specs/web-fetch.md#reformat-task: "no chunk is pending" is the first case of the end, whatever ended the task.
test("end: a task aborted right after its last chunk settled assembles content.md and settles completed", async (t) => {
  const e = await entry(t, 2);
  const abort = new AbortController();
  const fake = controller(emphasis, abort.signal);
  const outcome = await run(e.input(), {
    ...fake.controller,
    progress: (update: ProgressUpdate) => {
      fake.controller.progress(update);
      if (update.line !== undefined && update.counts?.pending === 0) {
        abort.abort(new Error("killed with Task kill"));
      }
    },
  });
  assert.equal(abort.signal.aborted, true);
  assert.deepEqual(outcome, { status: "completed", result: FINISHED(e) });
  const meta = await e.meta();
  assert.equal(meta.reformat?.state, "done");
  assert.equal(meta.reformat?.report, outcome.result);
  assert.equal(await readFile(e.paths.content, "utf8"), `_${block(0)}_\n\n_${block(1)}_\n`);
});

test("end: a task aborted while it assembles keeps done and settles completed", async (t) => {
  const e = await entry(t, 2);
  const abort = new AbortController();
  const fake = controller(emphasis, abort.signal);
  const realRename = fsp.rename;
  mock.method(fsp, "rename", async (from: string, to: string) => {
    // Step 3's first rename: the abort comes while it holds the lock.
    if (to === e.paths.content) abort.abort(new Error("killed with Task kill"));
    return realRename(from, to);
  });
  syncBuiltinESMExports();
  t.after(() => {
    mock.restoreAll();
    syncBuiltinESMExports();
  });
  const outcome = await run(e.input(), fake.controller);
  assert.equal(abort.signal.aborted, true);
  assert.deepEqual(outcome, { status: "completed", result: FINISHED(e) });
  const meta = await e.meta();
  assert.equal(meta.reformat?.state, "done");
  assert.equal(meta.reformat?.report, outcome.result);
  assert.equal(await readFile(e.paths.content, "utf8"), `_${block(0)}_\n\n_${block(1)}_\n`);
});

// specs/web-fetch.md#reformat-task: a failure starts the stop bound too; the chunks in flight stay pending.
test("a failed chunk write settles failed and records interrupted, the other chunk pending", async (t) => {
  const e = await entry(t, 2);
  // A directory where chunk file 0 goes: its rename fails.
  await mkdir(join(e.paths.chunks, "0.json", "blocker"), { recursive: true });
  const fake = controller((prompt, options) =>
    chunkOf(prompt) === 0 ? emphasis(prompt) : hang(prompt, options),
  );
  const outcome = await run(e.input(), fake.controller);
  assert.equal(outcome.status, "failed");
  assert.match(
    outcome.result,
    new RegExp(
      `^Reformat of ${CANONICAL} failed: cannot write the cache entry ${e.paths.dir}: .*\\. 0 of 2 chunks settled, 2 pending\\.\\nUnreadable reformat chunk files ignored: 1\\.$`,
    ),
  );
  const meta = await e.meta();
  assert.equal(meta.reformat?.state, "interrupted");
  assert.equal(meta.reformat?.report, outcome.result);
});
