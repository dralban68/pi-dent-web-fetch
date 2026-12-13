/** Lock tests (specs/web-fetch.md#tests): the entry lock of specs/web-fetch.md#entry-lock. */

import assert from "node:assert/strict";
import { AsyncLocalStorage } from "node:async_hooks";
import {
  chmod,
  mkdir,
  open,
  readFile,
  readdir,
  rm,
  stat,
  utimes,
  writeFile,
} from "node:fs/promises";
import fs, { existsSync, writeFileSync } from "node:fs";
import fsp from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { dirname, join } from "node:path";
import { mock, test, type TestContext } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { Worker } from "node:worker_threads";

import type { WebConfig } from "../lib/config.ts";
import {
  entryPaths,
  readEntry,
  sha256,
  writeEntryFiles,
  type EntryPaths,
  type Meta,
} from "../lib/cache.ts";
import type { CacheLocation } from "../lib/location.ts";
import {
  EntryLockError,
  LockWaitEnded,
  breakJobLocks,
  withEntryLock,
  withHolds,
  type HoldScope,
} from "../lib/lock.ts";
import { createReformatInstance } from "../lib/reformat-task.ts";
import { call, startServer, stubRegistry, tempDir, text } from "./helpers.ts";

const CANONICAL = "http://127.0.0.1/doc";
/** Runs work outside any hold, as a task started inside a call does. */
const detached = AsyncLocalStorage.snapshot();
const WORKER = new URL("./helpers/lock-worker.mjs", import.meta.url);

function fixture(overrides: Partial<Meta> = {}): Meta {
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
    bytes: 6,
    fileName: null,
    fileBytes: null,
    extractedSha256: sha256("first\n"),
    reformat: null,
    ...overrides,
  };
}

interface Store {
  readonly location: CacheLocation;
  readonly paths: EntryPaths;
  readonly lock: string;
}

/** An entry written once, and the path of its `.lock`. */
async function stored(t: TestContext): Promise<Store> {
  const cwd = await tempDir(t);
  const location: CacheLocation = { dir: join(cwd, "store"), owned: true };
  const paths = entryPaths(cwd, location.dir, CANONICAL);
  await writeEntryFiles(location, paths, {
    extracted: "first\n",
    content: "first\n",
    meta: fixture(),
  });
  return { location, paths, lock: join(paths.dir, ".lock") };
}

/** A holder record of another taker. */
const foreign = (pid = 999_999): string =>
  JSON.stringify({
    pid,
    thread: 3,
    job: null,
    token: "other",
    takenAt: "2025-01-01T00:00:00.000Z",
  });

/** Sets a file's modification time `ms` in the past: a lease not renewed since. */
async function age(path: string, ms: number): Promise<void> {
  const then = new Date(Date.now() - ms);
  await utimes(path, then, then);
}

/** A hold that ends when the test calls `release`, once `taken` has resolved. */
function holding(dir: string, scope: HoldScope = {}) {
  let release: () => void = () => {};
  let held: () => void = () => {};
  const taken = new Promise<void>((settle) => {
    held = settle;
  });
  const done = withHolds(scope, () =>
    withEntryLock(dir, async () => {
      held();
      await new Promise<void>((settle) => {
        release = settle;
      });
    }),
  );
  return { taken, done, release: () => release() };
}

const isEntry = (value: unknown): boolean => typeof value === "object" && value !== null;

// specs/web-fetch.md#entry-lock: a live `.lock` makes the taker check it again until it is released.
test("4.6 a read waits for a held lock and takes it when released", async (t) => {
  const s = await stored(t);
  await writeFile(s.lock, foreign());
  // A wait bounded by its signal ends while the lock is held, naming the holder.
  const waited = await readEntry(s.paths, AbortSignal.timeout(200)).then(
    () => undefined,
    (error: unknown) => error,
  );
  assert.ok(waited instanceof LockWaitEnded);
  assert.equal(
    waited.reason,
    `the lock ${s.lock} is held by process 999999, thread 3, since 2025-01-01T00:00:00.000Z`,
  );
  const read = readEntry(s.paths);
  await rm(s.lock);
  assert.ok(isEntry(await read));
});

// specs/web-fetch.md#entry-lock: the record of a thread's holds is shared by every extension instance in it.
test("4.6 holds asked for by two instances of the lock module in one thread are granted in order", async (t) => {
  const s = await stored(t);
  const copy: typeof import("../lib/lock.ts") = await import(
    new URL("../lib/lock.ts?instance=second", import.meta.url).href
  );
  for (let round = 0; round < 3; round += 1) {
    const order: string[] = [];
    const first = holding(s.paths.dir);
    await first.taken;
    const second = copy.withEntryLock(s.paths.dir, async () => {
      order.push("second instance");
    });
    const third = withEntryLock(s.paths.dir, async () => {
      order.push("first instance again");
    });
    first.release();
    await Promise.all([first.done, second, third]);
    assert.deepEqual(order, ["second instance", "first instance again"]);
  }
});

// specs/web-fetch.md#entry-lock: a hold asked for within a hold of the entry is part of it.
test("4.6 a hold asked for within the same call's hold is part of it", async (t) => {
  const s = await stored(t);
  const outcome = await withEntryLock(s.paths.dir, async () => {
    const outer = await readFile(s.lock);
    const inner = await withEntryLock(s.paths.dir, () => readFile(s.lock), {
      signal: AbortSignal.timeout(1000),
    });
    const entry = await readEntry(s.paths, AbortSignal.timeout(1000));
    return { same: outer.equals(inner), entry };
  });
  assert.equal(outcome.same, true);
  assert.ok(isEntry(outcome.entry));
  await assert.rejects(stat(s.lock), { code: "ENOENT" });
});

// specs/web-fetch.md#entry-lock: a task's holds are never part of the hold of the call that started
// it; its first read waits for the decision hold, which ends after `run` has returned.
test("4.6 a task started within a call's hold waits for that hold to end", async (t) => {
  const s = await stored(t);
  const order: string[] = [];
  let task: Promise<unknown> = Promise.resolve();
  await withEntryLock(s.paths.dir, async () => {
    const bounded = await detached(() =>
      withEntryLock(s.paths.dir, async () => "joined", { signal: AbortSignal.timeout(150) }),
    ).then(
      (value) => value,
      (error: unknown) => error,
    );
    assert.ok(bounded instanceof LockWaitEnded, "the task's hold is not part of the call's");
    task = detached(() =>
      withEntryLock(s.paths.dir, async () => {
        order.push("task read");
      }),
    );
    order.push("decision ended");
  });
  await task;
  assert.deepEqual(order, ["decision ended", "task read"]);
});

// specs/web-fetch.md#entry-lock: a `.lock` not renewed for `lockLease` is dead, whatever it holds.
test("4.6 a .lock not renewed for lockLease, and one that does not parse, are taken over", async (t) => {
  const s = await stored(t);
  const scope: HoldScope = { limits: { lockRefresh: 50, lockLease: 300 } };
  for (const content of [foreign(), "not a record {"]) {
    await writeFile(s.lock, content);
    await age(s.lock, 1000);
    const entry = await withHolds(scope, () => readEntry(s.paths, AbortSignal.timeout(2000)));
    assert.ok(isEntry(entry), content);
    await assert.rejects(stat(s.lock), { code: "ENOENT" });
  }
});

// specs/web-fetch.md#entry-lock: a dead `.lock.break` is removed, and the dead `.lock` then broken.
test("4.6 a .lock.break not renewed is taken over with the dead .lock", async (t) => {
  const s = await stored(t);
  await writeFile(s.lock, foreign());
  await writeFile(`${s.lock}.break`, foreign(888_888));
  await age(s.lock, 1000);
  await age(`${s.lock}.break`, 1000);
  const scope: HoldScope = { limits: { lockRefresh: 50, lockLease: 300 } };
  const entry = await withHolds(scope, () => readEntry(s.paths, AbortSignal.timeout(2000)));
  assert.ok(isEntry(entry));
  assert.deepEqual(
    (await readdir(s.paths.dir)).filter((name) => name.startsWith(".lock")),
    [],
  );
});

// specs/web-fetch.md#entry-lock: a breaker removes `.lock` only when it is still dead with the content judged.
test("4.6 a breaker leaves a .lock that another taker created while it was breaking", async (t) => {
  const s = await stored(t);
  await writeFile(s.lock, foreign());
  await age(s.lock, 1000);
  const realOpen = fsp.open;
  mock.method(fsp, "open", async (path: string, flags: string) => {
    // Another taker breaks the dead `.lock` and takes it first.
    if (path === `${s.lock}.break`) await writeFile(s.lock, foreign(777));
    return realOpen(path, flags);
  });
  syncBuiltinESMExports();
  t.after(() => {
    mock.restoreAll();
    syncBuiltinESMExports();
  });
  const scope: HoldScope = { limits: { lockRefresh: 50, lockLease: 300 } };
  const waited = await withHolds(scope, () => readEntry(s.paths, AbortSignal.timeout(150))).then(
    () => undefined,
    (error: unknown) => error,
  );
  assert.ok(waited instanceof LockWaitEnded);
  assert.equal(JSON.parse(await readFile(s.lock, "utf8")).pid, 777);
});

// specs/web-fetch.md#entry-lock: one breaker at a time; a live `.lock.break` makes a taker wait as for `.lock`.
test("4.6 a live .lock.break holds off a taker of a dead .lock until it is not renewed", async (t) => {
  const s = await stored(t);
  await writeFile(s.lock, foreign());
  await age(s.lock, 1000);
  await writeFile(`${s.lock}.break`, foreign(888_888));
  const start = performance.now();
  const scope: HoldScope = { limits: { lockRefresh: 50, lockLease: 300 } };
  const entry = await withHolds(scope, () => readEntry(s.paths, AbortSignal.timeout(2000)));
  assert.ok(isEntry(entry));
  assert.ok(performance.now() - start >= 250, "waited for the .lock.break to die");
});

// specs/web-fetch.md#entry-lock: a `.lock` whose record is not written yet is judged by the lease.
test("4.6 a .lock created but left empty is judged by the lease", async (t) => {
  const s = await stored(t);
  await writeFile(s.lock, "");
  const start = performance.now();
  const scope: HoldScope = { limits: { lockRefresh: 50, lockLease: 300 } };
  const entry = await withHolds(scope, () => readEntry(s.paths, AbortSignal.timeout(2000)));
  assert.ok(isEntry(entry));
  assert.ok(performance.now() - start >= 250, "alive until its lease ran out");
});

// specs/web-fetch.md#entry-lock: the holder record's fields.
test("4.6 the holder record holds the identity, the job, a new token per hold and takenAt", async (t) => {
  const s = await stored(t);
  const scope: HoldScope = { identity: { pid: 4242, thread: 7 }, job: "job-1" };
  const records = await withHolds(scope, async () => [
    await withEntryLock(s.paths.dir, () => readFile(s.lock, "utf8")),
    await withEntryLock(s.paths.dir, () => readFile(s.lock, "utf8")),
  ]);
  const [first, second] = records.map((record) => JSON.parse(record));
  assert.deepEqual(Object.keys(first), ["pid", "thread", "job", "token", "takenAt"]);
  assert.equal(first.pid, 4242);
  assert.equal(first.thread, 7);
  assert.equal(first.job, "job-1");
  assert.match(
    first.token,
    /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/,
  );
  assert.match(first.takenAt, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);
  assert.notEqual(first.token, second.token);
  const plain = await withEntryLock(s.paths.dir, () => readFile(s.lock, "utf8"));
  assert.deepEqual(JSON.parse(plain).job, null);
  assert.equal(JSON.parse(plain).pid, process.pid);
});

// specs/web-fetch.md#entry-lock: before each rename of a write, the holder checks `.lock`.
test("4.6 a holder whose .lock another record replaced between two renames loses its hold before the next", async (t) => {
  const s = await stored(t);
  const rename = fsp.rename;
  let renames = 0;
  mock.method(fsp, "rename", async (from: string, to: string) => {
    await rename(from, to);
    renames += 1;
    if (renames === 1) await writeFile(s.lock, foreign());
  });
  syncBuiltinESMExports();
  t.after(() => {
    mock.restoreAll();
    syncBuiltinESMExports();
  });
  const failure = await writeEntryFiles(s.location, s.paths, {
    extracted: "second\n",
    content: "other\n",
    meta: fixture({ bytes: 7 }),
  }).then(
    () => undefined,
    (error: unknown) => error,
  );
  assert.ok(failure instanceof EntryLockError);
  assert.equal(
    failure.message,
    `WebFetch: cannot lock the cache entry ${s.paths.dir}: the lock was lost`,
  );
  assert.equal(renames, 1, "no rename after the replaced .lock");
  assert.equal(await readFile(s.paths.extracted, "utf8"), "second\n");
  assert.equal(await readFile(s.paths.content, "utf8"), "first\n");
  assert.equal(await readFile(s.lock, "utf8"), foreign(), "another's .lock is not removed");
});

// specs/web-fetch.md#entry-lock: a read that found no entry directory took no lock, so a write in it
// fails its check before its first rename.
test("4.6 a write within a read hold that took no lock fails its check and renames nothing", async (t) => {
  const cwd = await tempDir(t);
  const location: CacheLocation = { dir: join(cwd, "store"), owned: true };
  const paths = entryPaths(cwd, location.dir, CANONICAL);
  const failure = await withEntryLock(
    paths.dir,
    // The entry directory appears after the read found none: the write creates it.
    () =>
      writeEntryFiles(location, paths, {
        extracted: "first\n",
        content: "first\n",
        meta: fixture(),
      }),
    { read: true },
  ).then(
    () => undefined,
    (error: unknown) => error,
  );
  assert.ok(failure instanceof EntryLockError);
  assert.equal(failure.reason, "the lock was lost");
  assert.deepEqual(await readdir(paths.dir), []);
});

// specs/web-fetch.md#entry-lock: before each removal that a write makes, the holder checks `.lock`.
test("4.6 a holder whose .lock another record replaced after its renames removes no stray stored file", async (t) => {
  const s = await stored(t);
  const stray = join(s.paths.dir, "file.bin");
  await writeFile(stray, "stored");
  const rename = fsp.rename;
  mock.method(fsp, "rename", async (from: string, to: string) => {
    await rename(from, to);
    if (to === s.paths.meta) await writeFile(s.lock, foreign());
  });
  syncBuiltinESMExports();
  t.after(() => {
    mock.restoreAll();
    syncBuiltinESMExports();
  });
  const failure = await writeEntryFiles(s.location, s.paths, {
    extracted: "second\n",
    content: "other\n",
    meta: fixture({ bytes: 7 }),
  }).then(
    () => undefined,
    (error: unknown) => error,
  );
  assert.ok(failure instanceof EntryLockError);
  assert.equal(failure.reason, "the lock was lost");
  assert.equal(await readFile(stray, "utf8"), "stored", "no removal after the replaced .lock");
  assert.equal(await readFile(s.lock, "utf8"), foreign(), "another's .lock is not removed");
});

// specs/web-fetch.md#entry-lock: the onEnd handler breaks its job's `.lock` one breaker at a time.
test("4.6 breakJobLocks waits while another breaker's .lock.break is alive, then breaks the job's .lock", async (t) => {
  const s = await stored(t);
  const record = { pid: 1, thread: 1, job: "job-1", token: "t", takenAt: new Date().toISOString() };
  await writeFile(s.lock, JSON.stringify(record));
  await writeFile(`${s.lock}.break`, foreign(888_888));
  const start = performance.now();
  await breakJobLocks(s.paths.dir, "job-1", { limits: { lockRefresh: 50, lockLease: 300 } });
  assert.ok(performance.now() - start >= 250, "waited for the other breaker's .lock.break to die");
  assert.deepEqual(
    (await readdir(s.paths.dir)).filter((name) => name.startsWith(".lock")),
    [],
  );
});

// specs/web-fetch.md#reformat-task, specs/web-fetch.md#entry-lock: the onEnd handler breaks its job's
// `.lock.break` and `.lock` before it returns, so a job queued behind it finds neither.
test("4.6 breakJobLocks breaks the job's .lock.break and .lock before it returns its promise", async (t) => {
  const s = await stored(t);
  const record = (token: string): string =>
    JSON.stringify({ pid: 1, thread: 1, job: "job-1", token, takenAt: new Date().toISOString() });
  await writeFile(`${s.lock}.break`, record("b"));
  await writeFile(s.lock, record("l"));
  const breaking = breakJobLocks(s.paths.dir, "job-1", {
    limits: { lockRefresh: 50, lockLease: 300 },
  });
  assert.equal(existsSync(`${s.lock}.break`), false);
  assert.equal(existsSync(s.lock), false);
  await breaking;
});

// specs/web-fetch.md#entry-lock: holding `.lock.break`, the onEnd handler removes `.lock` only when it
// still holds the job's record byte for byte.
test("4.6 breakJobLocks leaves a .lock that another taker created while it was breaking", async (t) => {
  const s = await stored(t);
  const record = { pid: 1, thread: 1, job: "job-1", token: "t", takenAt: new Date().toISOString() };
  await writeFile(s.lock, JSON.stringify(record));
  const realOpenSync = fs.openSync;
  mock.method(fs, "openSync", (path: string, flags: string) => {
    // As the handler takes `.lock.break`, another taker breaks the job's `.lock` and takes it.
    if (path === `${s.lock}.break` && flags === "wx") writeFileSync(s.lock, foreign(777));
    return realOpenSync(path, flags);
  });
  syncBuiltinESMExports();
  t.after(() => {
    mock.restoreAll();
    syncBuiltinESMExports();
  });
  await breakJobLocks(s.paths.dir, "job-1", { limits: { lockRefresh: 50, lockLease: 300 } });
  assert.equal(JSON.parse(await readFile(s.lock, "utf8")).pid, 777);
  assert.equal(existsSync(`${s.lock}.break`), false);
});

// specs/web-fetch.md#writing: a call's write removes the temporary files a writer left behind.
test("4.3 leftover .tmp files are removed by the next write", async (t) => {
  const s = await stored(t);
  await mkdir(s.paths.chunks, { recursive: true });
  const left = [join(s.paths.dir, ".abc.tmp"), join(s.paths.chunks, ".def.tmp")];
  for (const path of left) await writeFile(path, "partial");
  await writeFile(join(s.paths.dir, "kept.tmp"), "not a temporary file");
  const outcome = await writeEntryFiles(s.location, s.paths, {
    extracted: "first\n",
    content: "first\n",
    meta: fixture(),
    fromFetch: true,
  });
  assert.deepEqual(outcome.notices, []);
  for (const path of left) await assert.rejects(stat(path), { code: "ENOENT" });
  assert.equal(await readFile(join(s.paths.dir, "kept.tmp"), "utf8"), "not a temporary file");
});

// specs/web-fetch.md#entry-lock: a removal of `.lock` that fails is reported, never silent.
test("4.6 a .lock that cannot be removed gives its notice", async (t) => {
  if (process.getuid?.() === 0) {
    t.skip("a folder the user cannot write needs a user that is not root");
    return;
  }
  const s = await stored(t);
  const notices: string[] = [];
  await withHolds({ notice: (notice) => notices.push(notice) }, () =>
    withEntryLock(s.paths.dir, () => chmod(s.paths.dir, 0o555)),
  );
  await chmod(s.paths.dir, 0o755);
  assert.equal(notices.length, 1);
  assert.match(notices[0] ?? "", /^Cannot remove the lock .+\/\.lock: .+\.$/);
  assert.ok(notices[0]?.includes(s.lock));
});

// specs/web-fetch.md#timeout-and-cap, specs/web-fetch.md#entry-lock: a call's wait ends at its stage's bound.
test("4.6 a call waiting for a held lock fails as its stage does", async (t) => {
  const server = await startServer(t);
  const cwd = await tempDir(t);
  server.route("/doc", text("# Doc\n\nSome text.\n"));
  const url = `${server.origin}/doc`;
  const first = await call(cwd, { url });
  const lock = join(cwd, first.details.path, "..", ".lock");
  await writeFile(lock, foreign());
  // Timed from the start of the `cache` stage, whose `idle` bound fires 300 ms later.
  let start = Number.NaN;
  const onUpdate = (update: { details: { stage?: string } }): void => {
    if (update.details.stage === "cache") start = performance.now();
  };
  await assert.rejects(call(cwd, { url }, { limits: { idle: 300 }, onUpdate }), {
    message: new RegExp(`^WebFetch: timed out in cache after \\d+\\.\\d s: ${url}$`),
  });
  // The wait itself ends at the bound: the watchdog would end the call only its grace (500 ms) later.
  const took = performance.now() - start;
  assert.ok(took < 300 + 500, `the wait ended at the stage's bound (${took} ms)`);
});

/** Starts the lock test worker; terminated after the test. */
function worker(t: TestContext, data: Record<string, unknown>): Worker {
  const started = new Worker(WORKER, { workerData: data });
  t.after(() => started.terminate());
  return started;
}

function message(from: Worker): Promise<Record<string, unknown>> {
  return new Promise((done, fail) => {
    from.once("message", done);
    from.once("error", fail);
  });
}

// specs/web-fetch.md#entry-lock: one lock across threads, each with its own record of holds.
test("4.6 a worker thread and this thread taking one entry's lock in a loop never overlap", async (t) => {
  const s = await stored(t);
  const limits = { lockRefresh: 20, lockLease: 5000 };
  const rounds = 20;
  const other = worker(t, { dir: s.paths.dir, mode: "loop", rounds, limits });
  await message(other);
  const finished = message(other);
  let overlaps = 0;
  const marker = join(s.paths.dir, "inside");
  for (let round = 0; round < rounds; round += 1) {
    await withHolds({ limits }, () =>
      withEntryLock(s.paths.dir, async () => {
        try {
          await (await open(marker, "wx")).close();
        } catch {
          overlaps += 1;
          return;
        }
        await sleep(3);
        await rm(marker);
      }),
    );
  }
  const theirs = await finished;
  assert.equal(overlaps, 0);
  assert.equal(theirs.overlaps, 0);
});

// specs/web-fetch.md#entry-lock: a holder renews its lease; one terminated with no cleanup loses it.
test("4.6 a worker holding the lock keeps it renewed, and once terminated loses it after lockLease", async (t) => {
  const s = await stored(t);
  const limits = { lockRefresh: 50, lockLease: 400 };
  const holder = worker(t, { dir: s.paths.dir, mode: "hold", limits });
  await message(holder);
  const record = JSON.parse(await readFile(s.lock, "utf8"));
  assert.equal(record.thread, holder.threadId);
  // Past `lockLease`, the renewals keep the lock alive: the wait ends with the holder named.
  const waited = await withHolds({ limits }, () =>
    readEntry(s.paths, AbortSignal.timeout(1000)),
  ).then(
    () => undefined,
    (error: unknown) => error,
  );
  assert.ok(waited instanceof LockWaitEnded);
  assert.equal(
    waited.reason,
    `the lock ${s.lock} is held by process ${process.pid}, thread ${holder.threadId}, since ${record.takenAt}`,
  );
  await holder.terminate();
  const start = performance.now();
  const entry = await withHolds({ limits }, () => readEntry(s.paths, AbortSignal.timeout(3000)));
  assert.ok(isEntry(entry));
  assert.ok(performance.now() - start >= 300, "taken only once the lease ran out");
});

// specs/web-fetch.md#reuse: a running state of this process's pid with no task running for it is orphaned at once.
test("7.2 a running state of this process's pid is resumed at once; another pid's is not", async (t) => {
  const server = await startServer(t);
  const cwd = await tempDir(t);
  const body = `${["p0 one", "p1 two"].join("\n\n")}\n`;
  server.route("/doc", text(body));
  const url = `${server.origin}/doc`;
  const stub = stubRegistry((prompt) => ({ text: `_${prompt}_` }));
  const config: WebConfig = { reformatModel: "stub/fast", diagnostics: [] };
  const instance = createReformatInstance();
  const first = await call(cwd, { url }, { config, registry: stub.registry, instance });
  const metaPath = join(dirname(join(cwd, first.details.path)), "meta.json");
  const meta = JSON.parse(await readFile(metaPath, "utf8"));
  const now = new Date().toISOString();
  meta.reformat = {
    model: "stub/fast",
    sourceSha256: meta.extractedSha256,
    state: "running",
    pid: 4242,
    startedAt: now,
    progressAt: now,
    updatedAt: now,
    finishedAt: null,
    report: null,
    chunks: 1,
    pending: 1,
    reformatted: 0,
    kept: {},
    parts: [{ result: "pending", length: body.length }],
  };
  await writeFile(metaPath, JSON.stringify(meta));
  const reformat = (pid: number) =>
    call(
      cwd,
      { url, action: "reformat" },
      { config, registry: stub.registry, instance, identity: { pid, thread: 0 } },
    );
  const other = await reformat(4343);
  assert.ok(
    other.details.notices.includes(
      "Reformat by stub/fast is running in another process; not started.",
    ),
  );
  const own = await reformat(4242);
  assert.deepEqual(own.details.task, { taskId: null, joined: false });
  await instance.idle();
  const after = JSON.parse(await readFile(metaPath, "utf8"));
  assert.equal(after.reformat.state, "done");
  assert.equal(after.reformat.pid, 4242);
});
