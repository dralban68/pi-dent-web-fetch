/** Deadline tests (specs/web-fetch.md#tests): stages, their bounds, the watchdog, progress and timings. */

import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test, { type TestContext } from "node:test";
import { gzipSync } from "node:zlib";

import type { Stage } from "../lib/errors.ts";
import { WebFetchSchema, type WebFetchProgress } from "../lib/tool.ts";
import { call, resultText, startServer, tempDir, text, type TestServer } from "./helpers.ts";

const PAGE = "# Page\n\nSome text.\n";
/** A deadline the idle bound never reaches first, so each stage ends at the deadline. */
const AT_DEADLINE = { deadline: 600, idle: 10_000 } as const;
/**
 * A write stall runs after a real fetch and extraction, which the extraction worker must finish
 * before `reserve`: `reserve` is the time kept for the fallback and the write, and a seam `reserve`
 * applies as given (specs/web-fetch.md#test-seam), so 500 ms of it leave the worker most of a
 * 1500 ms deadline. A tenth of the deadline (60 ms here) is not enough under load.
 */
const AT_WRITE = { deadline: 1500, reserve: 500, idle: 10_000 } as const;
/** An idle bound well before the deadline. */
const AT_IDLE = { deadline: 5_000, idle: 300 } as const;

/** A host name the fake resolver answers with the loopback server, so the call runs `resolve`. */
async function setup(t: TestContext) {
  const server = await startServer(t);
  const cwd = await tempDir(t);
  server.route("/page", text(PAGE));
  const port = new URL(server.origin).port;
  const url = `http://pages.test:${port}/page`;
  const resolve = async () => ["127.0.0.1"];
  return { server, cwd, url, resolve };
}

type Outcome =
  | { readonly ms: number; readonly error: Error; readonly result?: undefined }
  | {
      readonly ms: number;
      readonly result: Awaited<ReturnType<typeof call>>;
      readonly error?: undefined;
    };

async function settle(work: Promise<Awaited<ReturnType<typeof call>>>): Promise<Outcome> {
  const start = performance.now();
  try {
    const result = await work;
    return { ms: performance.now() - start, result };
  } catch (error) {
    assert.ok(error instanceof Error);
    return { ms: performance.now() - start, error };
  }
}

function timedOut(stage: Stage): RegExp {
  return new RegExp(
    `^WebFetch: timed out in ${stage} after \\d+\\.\\d s: http://pages\\.test:\\d+/page$`,
  );
}

function failedWith(outcome: Outcome, pattern: RegExp): void {
  assert.ok(outcome.error !== undefined, "the call must fail");
  assert.match(outcome.error.message, pattern);
}

/** Never answers, holding the connection open until the server closes. */
function silent(server: TestServer, path: string): void {
  server.route(path, () => {});
}

// specs/web-fetch.md#timeout-and-cap, specs/web-fetch.md#test-seam: the deadline invariant.
for (const stage of ["cache", "write"] as const) {
  test(`timeout-and-cap: a stalled ${stage} stage settles by the deadline with its timeout error`, async (t) => {
    const { cwd, url, resolve } = await setup(t);
    const limits = stage === "write" ? AT_WRITE : AT_DEADLINE;
    const outcome = await settle(call(cwd, { url }, { resolve, limits, stall: stage }));
    failedWith(outcome, timedOut(stage));
    assert.ok(outcome.ms <= limits.deadline + 1000, `settled after ${outcome.ms} ms`);
  });
}

// specs/web-fetch.md#writing, specs/web-fetch.md#stale-copy: a cut write serves no stale copy.
test("stale-copy: a refetch whose write passes the deadline fails and serves no stale copy", async (t) => {
  const { cwd, url, resolve } = await setup(t);
  await call(cwd, { url }, { resolve });
  const outcome = await settle(
    call(cwd, { url, refresh: true }, { resolve, limits: AT_WRITE, stall: "write" }),
  );
  failedWith(outcome, timedOut("write"));
  assert.ok(outcome.ms <= AT_WRITE.deadline + 1000, `settled after ${outcome.ms} ms`);
});

// specs/web-fetch.md#extraction-worker, specs/web-fetch.md#timeout-and-cap: the `extract` stage of the
// deadline invariant stalls only its extraction, so a call with no entry serves the fallback.
// The worker stops at 500 ms; the reserve leaves the fallback worker and the write room under load.
const EXTRACT_LIMITS = { deadline: 2000, reserve: 1500, idle: 10_000 } as const;

test("timeout-and-cap: a stalled extract stage with no entry settles by the deadline with the fallback", async (t) => {
  const { cwd, url, resolve } = await setup(t);
  const outcome = await settle(
    call(cwd, { url }, { resolve, limits: EXTRACT_LIMITS, stall: "extract" }),
  );
  assert.ok(outcome.result !== undefined, outcome.error?.message ?? "no result");
  assert.ok(outcome.ms <= EXTRACT_LIMITS.deadline + 1000, `settled after ${outcome.ms} ms`);
  const { details } = outcome.result;
  assert.equal(details.status, "fetched");
  assert.equal(details.plainText, true);
  assert.ok(
    details.notices.some((notice) => /^Extraction timed out after \d+\.\d s; served /.test(notice)),
    details.notices.join(" / "),
  );
});

// specs/web-fetch.md#extraction-worker, specs/web-fetch.md#stale-copy: with an entry, the stopped worker
// fails the call with the timeout naming `extract`, which serves the entry stale.
test("timeout-and-cap: a stalled extract stage with an entry settles by the deadline with a stale copy", async (t) => {
  const { cwd, url, resolve } = await setup(t);
  const first = await call(cwd, { url }, { resolve });
  const outcome = await settle(
    call(cwd, { url, refresh: true }, { resolve, limits: EXTRACT_LIMITS, stall: "extract" }),
  );
  assert.ok(outcome.result !== undefined, outcome.error?.message ?? "no result");
  assert.ok(outcome.ms <= EXTRACT_LIMITS.deadline + 1000, `settled after ${outcome.ms} ms`);
  const { details } = outcome.result;
  assert.equal(details.status, "stale");
  assert.equal(details.fetchedAt, first.details.fetchedAt);
  const notice = details.notices.at(-1) ?? "";
  assert.match(notice, /^Refetch failed \(WebFetch: timed out in extract after \d+\.\d s: /);
  assert.ok(notice.endsWith(`; serving the copy fetched at ${first.details.fetchedAt}.`));
  assert.equal(await readFile(first.details.absolutePath, "utf8"), PAGE);
});

for (const stage of ["resolve", "request", "body"] as const) {
  test(`timeout-and-cap: a stalled ${stage} stage with no entry settles by the deadline with its timeout error`, async (t) => {
    const { cwd, url, resolve } = await setup(t);
    const outcome = await settle(
      call(cwd, { url }, { resolve, limits: AT_DEADLINE, stall: stage }),
    );
    failedWith(outcome, timedOut(stage));
    assert.ok(outcome.ms <= AT_DEADLINE.deadline + 1000, `settled after ${outcome.ms} ms`);
  });

  // specs/web-fetch.md#stale-copy: a timeout serves the entry unchanged.
  test(`stale-copy: a stalled ${stage} stage with an entry serves it stale by the deadline`, async (t) => {
    const { cwd, url, resolve } = await setup(t);
    const first = await call(cwd, { url }, { resolve });
    const outcome = await settle(
      call(cwd, { url, refresh: true }, { resolve, limits: AT_DEADLINE, stall: stage }),
    );
    assert.ok(outcome.result !== undefined, outcome.error?.message ?? "no result");
    assert.ok(outcome.ms <= AT_DEADLINE.deadline + 1000, `settled after ${outcome.ms} ms`);
    const { details } = outcome.result;
    assert.equal(details.status, "stale");
    assert.equal(details.fetchedAt, first.details.fetchedAt);
    const notice = details.notices.at(-1) ?? "";
    assert.match(notice, new RegExp(`^Refetch failed \\(WebFetch: timed out in ${stage} after `));
    assert.ok(notice.endsWith(`; serving the copy fetched at ${first.details.fetchedAt}.`));
    assert.equal(await readFile(first.details.absolutePath, "utf8"), PAGE);
  });
}

// specs/web-fetch.md#timeout-and-cap: each fetch stage ends at its `idle` bound.
test("timeout-and-cap: a resolution that never answers ends at the idle bound", async (t) => {
  const { cwd, url } = await setup(t);
  const never = () => new Promise<string[]>(() => {});
  const outcome = await settle(call(cwd, { url }, { resolve: never, limits: AT_IDLE }));
  failedWith(outcome, timedOut("resolve"));
  assert.ok(outcome.ms < AT_IDLE.deadline, `settled after ${outcome.ms} ms`);
});

// specs/web-fetch.md#retries: each attempt's hop ends at the idle bound, and is retried.
test("timeout-and-cap: a hop that sends no headers ends at the idle bound", async (t) => {
  const { server, cwd, url, resolve } = await setup(t);
  silent(server, "/page");
  const limits = { ...AT_IDLE, backoff: 10 };
  const outcome = await settle(call(cwd, { url }, { resolve, limits }));
  failedWith(
    outcome,
    /^WebFetch: timed out in request after \d+\.\d s: http:\/\/pages\.test:\d+\/page \(after 3 attempts\)$/,
  );
  assert.ok(outcome.ms < AT_IDLE.deadline, `settled after ${outcome.ms} ms`);
});

// specs/web-fetch.md#timeout-and-cap, specs/web-fetch.md#test-seam: `retry`, reached through a 503.
test("timeout-and-cap: a stalled retry stage settles by the deadline with its timeout error", async (t) => {
  const { server, cwd, url, resolve } = await setup(t);
  server.route("/page", (_req, res) => res.writeHead(503).end());
  const limits = { ...AT_DEADLINE, backoff: 10 };
  const outcome = await settle(call(cwd, { url }, { resolve, limits, stall: "retry" }));
  failedWith(outcome, timedOut("retry"));
  assert.ok(outcome.ms <= limits.deadline + 1000, `settled after ${outcome.ms} ms`);
});

// specs/web-fetch.md#stale-copy: a timeout in `retry` serves the entry stale.
test("stale-copy: a stalled retry stage with an entry serves it stale by the deadline", async (t) => {
  const { server, cwd, url, resolve } = await setup(t);
  const first = await call(cwd, { url }, { resolve });
  server.route("/page", (_req, res) => res.writeHead(503).end());
  const limits = { ...AT_DEADLINE, backoff: 10 };
  const outcome = await settle(
    call(cwd, { url, refresh: true }, { resolve, limits, stall: "retry" }),
  );
  assert.ok(outcome.result !== undefined, outcome.error?.message ?? "no result");
  assert.ok(outcome.ms <= limits.deadline + 1000, `settled after ${outcome.ms} ms`);
  assert.equal(outcome.result.details.status, "stale");
  assert.match(
    outcome.result.details.notices.at(-1) ?? "",
    /^Refetch failed \(WebFetch: timed out in retry after /,
  );
  assert.equal(outcome.result.details.fetchedAt, first.details.fetchedAt);
});

test("timeout-and-cap: an unencoded body that stalls ends at the idle bound", async (t) => {
  const { server, cwd, url, resolve } = await setup(t);
  server.route("/page", (_req, res) => {
    res.writeHead(200, { "content-type": "text/markdown" });
    res.write("# Start\n");
  });
  const outcome = await settle(call(cwd, { url }, { resolve, limits: AT_IDLE }));
  failedWith(outcome, timedOut("body"));
  assert.ok(outcome.ms < AT_IDLE.deadline, `settled after ${outcome.ms} ms`);
});

/** Sends the headers and the first bytes of a gzip body, then nothing. */
function stalledGzip(server: TestServer): void {
  const zipped = gzipSync(Buffer.from(`# Zipped\n\n${"word ".repeat(20_000)}`));
  server.route("/page", (_req, res) => {
    res.writeHead(200, { "content-type": "text/markdown", "content-encoding": "gzip" });
    res.write(zipped.subarray(0, 64));
  });
}

test("timeout-and-cap: a gzip body that stalls ends at the idle bound naming body", async (t) => {
  const { server, cwd, url, resolve } = await setup(t);
  stalledGzip(server);
  const outcome = await settle(call(cwd, { url }, { resolve, limits: AT_IDLE }));
  failedWith(outcome, timedOut("body"));
  assert.ok(outcome.ms < AT_IDLE.deadline, `settled after ${outcome.ms} ms`);
});

test("timeout-and-cap: the abort signal ends a stalled gzip body within 1000 ms, with no stale copy", async (t) => {
  const { server, cwd, url, resolve } = await setup(t);
  await call(cwd, { url }, { resolve });
  stalledGzip(server);
  const controller = new AbortController();
  let abortedAt = 0;
  const onUpdate = (update: { details: WebFetchProgress }) => {
    if (update.details.stage !== "body") return;
    abortedAt = performance.now();
    controller.abort();
  };
  const start = performance.now();
  const outcome = await settle(
    call(
      cwd,
      { url, refresh: true },
      { resolve, limits: { deadline: 10_000 }, signal: controller.signal, onUpdate },
    ),
  );
  failedWith(outcome, /^WebFetch: cancelled$/);
  assert.ok(abortedAt > 0, "the body stage started");
  const sinceAbort = start + outcome.ms - abortedAt;
  assert.ok(sinceAbort <= 1000, `settled ${sinceAbort} ms after the abort`);
});

test("timeout-and-cap: the abort signal ends a stage that ignores it within 1000 ms", async (t) => {
  const { cwd, url, resolve } = await setup(t);
  const controller = new AbortController();
  let abortedAt = 0;
  const onUpdate = (update: { details: WebFetchProgress }) => {
    if (update.details.stage !== "write") return;
    abortedAt = performance.now();
    controller.abort();
  };
  const start = performance.now();
  const outcome = await settle(
    call(
      cwd,
      { url },
      {
        resolve,
        limits: { deadline: 10_000 },
        stall: "write",
        signal: controller.signal,
        onUpdate,
      },
    ),
  );
  failedWith(outcome, /^WebFetch: cancelled$/);
  const sinceAbort = start + outcome.ms - abortedAt;
  assert.ok(abortedAt > 0 && sinceAbort <= 1000, `settled ${sinceAbort} ms after the abort`);
});

test("timeout-and-cap: a slow but steady body, never idle, ends at the deadline naming body", async (t) => {
  const { server, cwd, url, resolve } = await setup(t);
  server.route("/page", (_req, res) => {
    res.writeHead(200, { "content-type": "text/markdown" });
    const timer = setInterval(() => res.write("x"), 50);
    res.on("close", () => clearInterval(timer));
  });
  const limits = { deadline: 600, idle: 300 };
  const outcome = await settle(call(cwd, { url }, { resolve, limits }));
  failedWith(outcome, timedOut("body"));
  assert.ok(outcome.ms <= limits.deadline + 1000, `settled after ${outcome.ms} ms`);
});

// specs/web-fetch.md#timeout-and-cap: a stage ends at its own bound, long before a long deadline.
test("timeout-and-cap: a 3600 s timeout with a stalled resolve settles within idle plus 1000 ms", async (t) => {
  const { cwd, url, resolve } = await setup(t);
  const idle = 300;
  const outcome = await settle(
    call(cwd, { url, timeout: 3600 }, { resolve, limits: { idle }, stall: "resolve" }),
  );
  failedWith(outcome, timedOut("resolve"));
  assert.ok(outcome.ms <= idle + 1000, `settled after ${outcome.ms} ms`);
});

// specs/web-fetch.md#timeout-and-cap: a deadline past the longest timer is armed in steps.
test("timeout-and-cap: a timeout above 2147484 s is not ended early and ends at its time", async (t) => {
  const { cwd, url, resolve } = await setup(t);
  t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
  const seconds = 2_147_485;
  const deadlineMs = seconds * 1000;
  let atWrite: () => void = () => {};
  const writing = new Promise<void>((reached) => {
    atWrite = reached;
  });
  const onUpdate = (update: { details: WebFetchProgress }) => {
    if (update.details.stage === "write") atWrite();
  };
  const outcome = settle(
    call(cwd, { url, timeout: seconds }, { resolve, stall: "write", onUpdate }),
  );
  await writing;
  let ended = false;
  void outcome.then(() => {
    ended = true;
  });
  t.mock.timers.tick(deadlineMs - 1000);
  await new Promise((later) => setImmediate(later));
  assert.equal(ended, false, "the call is not ended before its deadline");
  t.mock.timers.tick(1000);
  // The watchdog's grace is armed at the deadline, so it fires in a later tick of the fake clock.
  t.mock.timers.tick(500);
  failedWith(await outcome, timedOut("write"));
});

// specs/web-fetch.md#tool, specs/web-fetch.md#timeout-and-cap: the `timeout` parameter.
test("tool: a timeout shorter than the default ends a stalled body", async (t) => {
  const { server, cwd, url, resolve } = await setup(t);
  stalledGzip(server);
  const outcome = await settle(
    call(cwd, { url, timeout: 0.5 }, { resolve, limits: { deadline: 5_000, idle: 10_000 } }),
  );
  failedWith(outcome, timedOut("body"));
  assert.ok(outcome.ms <= 500 + 1000, `settled after ${outcome.ms} ms`);
});

test("tool: a body that outlasts the default deadline is fetched under a longer timeout", async (t) => {
  const { server, cwd, url, resolve } = await setup(t);
  server.route("/page", (_req, res) => {
    res.writeHead(200, { "content-type": "text/markdown" });
    res.write("# Late\n\n");
    const timer = setTimeout(() => res.end("Done.\n"), 400);
    res.on("close", () => clearTimeout(timer));
  });
  const result = await call(cwd, { url, timeout: 3 }, { resolve, limits: { deadline: 200 } });
  assert.equal(result.details.status, "fetched");
  assert.equal(await readFile(result.details.absolutePath, "utf8"), "# Late\n\nDone.\n");
});

test("tool: a timeout of 0, a negative or a non-finite one is refused", async (t) => {
  const { cwd, url, resolve } = await setup(t);
  for (const timeout of [0, -1, Number.POSITIVE_INFINITY, Number.NaN]) {
    await assert.rejects(call(cwd, { url, timeout }, { resolve }), {
      message: "WebFetch: timeout must be a number above 0",
    });
  }
});

test("tool: the schema declares exclusiveMinimum 0 and no maximum for timeout", () => {
  const timeout = WebFetchSchema.properties.timeout as unknown as Record<string, unknown>;
  assert.equal(timeout.exclusiveMinimum, 0);
  assert.equal("maximum" in timeout, false);
});

// specs/web-fetch.md#progress, specs/web-fetch.md#result-text, specs/web-fetch.md#details.
test("progress: one update per stage run, and the Timings line and details.timings, fetched then cached", async (t) => {
  const { cwd, url, resolve } = await setup(t);
  const updates: WebFetchProgress[] = [];
  const texts: string[] = [];
  const onUpdate = (update: {
    content: { type: string; text?: string }[];
    details: WebFetchProgress;
  }) => {
    updates.push(update.details);
    texts.push(resultText(update));
  };
  const fetched = await call(cwd, { url }, { resolve, onUpdate });
  const stages = ["cache", "resolve", "request", "body", "extract", "write"];
  assert.deepEqual(
    updates.map((update) => update.stage),
    stages,
  );
  assert.deepEqual(
    texts,
    stages.map((stage) => `WebFetch: ${stage}`),
  );
  const elapsed = updates.map((update) => update.elapsedMs);
  assert.ok(elapsed.every((ms, i) => Number.isInteger(ms) && ms >= (elapsed[i - 1] ?? 0)));
  assertTimings(fetched, [...stages, "total"]);

  updates.length = 0;
  const cached = await call(cwd, { url }, { resolve, onUpdate });
  assert.equal(cached.details.status, "cached");
  assert.deepEqual(
    updates.map((update) => update.stage),
    ["cache"],
  );
  assertTimings(cached, ["cache", "total"]);
});

function assertTimings(result: Awaited<ReturnType<typeof call>>, names: string[]): void {
  const { timings } = result.details;
  assert.deepEqual(Object.keys(timings), names);
  assert.ok(Object.values(timings).every((ms) => Number.isInteger(ms) && ms >= 0));
  const line = names.map((name) => `${name} ${timings[name]} ms`).join(", ");
  assert.ok(resultText(result).split("\n").includes(`Timings: ${line}`));
}
