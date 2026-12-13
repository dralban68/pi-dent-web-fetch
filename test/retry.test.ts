/** Retry tests (specs/web-fetch.md#tests): attempts, causes, backoff, Retry-After, the deadline. */

import assert from "node:assert/strict";
import type { ServerResponse } from "node:http";
import test from "node:test";

import type { WebFetchProgress } from "../lib/tool.ts";
import { call, resultText, startServer, tempDir, type TestServer } from "./helpers.ts";

const DOC = "# Doc\n\nSome text.\n";
/** A short `backoff` (specs/web-fetch.md#test-seam), so a retry waits a few ms. */
const FAST = { backoff: 5 } as const;
/** An `idle` the first attempt passes on purpose, and the second, answered at once, never reaches. */
const SECOND_IDLE = 1000;

function ok(res: ServerResponse): void {
  res.writeHead(200, { "content-type": "text/markdown; charset=utf-8" });
  res.end(DOC);
}

/** Routes `path` to answer each request with the next of `answers`, the last one repeated; records when each came. */
function sequence(
  server: TestServer,
  path: string,
  answers: readonly ((res: ServerResponse) => void)[],
): number[] {
  const times: number[] = [];
  server.route(path, (_req, res) => {
    times.push(performance.now());
    const answer = answers[Math.min(times.length - 1, answers.length - 1)];
    answer?.(res);
  });
  return times;
}

const status =
  (code: number, headers: Record<string, string> = {}) =>
  (res: ServerResponse): void => {
    res.writeHead(code, headers).end();
  };

const reset = (res: ServerResponse): void => {
  res.socket?.destroy();
};

interface Progress {
  readonly text: string;
  readonly details: WebFetchProgress;
}

function recorder(): { updates: Progress[]; onUpdate: (update: unknown) => void } {
  const updates: Progress[] = [];
  return {
    updates,
    onUpdate: (update) => {
      const value = update as { content: { text?: string }[]; details: WebFetchProgress };
      updates.push({ text: value.content[0]?.text ?? "", details: value.details });
    },
  };
}

// specs/web-fetch.md#retries, specs/web-fetch.md#result-text, specs/web-fetch.md#progress
test("retries: a 503 then a 200 is fetched after 2 attempts, with the Attempts line and one retry update", async (t) => {
  const server = await startServer(t);
  sequence(server, "/doc", [status(503), ok]);
  const { updates, onUpdate } = recorder();
  const result = await call(
    await tempDir(t),
    { url: `${server.origin}/doc` },
    { limits: FAST, onUpdate },
  );
  assert.equal(result.details.status, "fetched");
  assert.equal(result.details.attempts, 2);
  assert.equal(result.details.httpStatus, 200);
  assert.ok(resultText(result).split("\n").includes("Attempts: 2"));
  const retries = updates.filter((update) => update.details.stage === "retry");
  assert.equal(retries.length, 1);
  assert.match(retries[0]?.text ?? "", /^WebFetch: retry 1 of 2 in \d+\.\d s \(HTTP 503\)$/);
  assert.equal(retries[0]?.details.retry, 1);
  assert.equal(retries[0]?.details.cause, "HTTP 503");
});

// specs/web-fetch.md#result-text: no `Attempts:` line after one attempt.
test("retries: a call of one attempt has no Attempts line", async (t) => {
  const server = await startServer(t);
  server.route("/doc", (_req, res) => ok(res));
  const result = await call(await tempDir(t), { url: `${server.origin}/doc` });
  assert.equal(result.details.attempts, 1);
  assert.ok(!resultText(result).includes("\nAttempts:"));
});

// specs/web-fetch.md#retries: at most 3 attempts, and the error's suffix.
test("retries: three 503s fail after 3 attempts", async (t) => {
  const server = await startServer(t);
  const times = sequence(server, "/doc", [status(503)]);
  await assert.rejects(call(await tempDir(t), { url: `${server.origin}/doc` }, { limits: FAST }), {
    message: `WebFetch: HTTP 503 from ${server.origin}/doc (after 3 attempts)`,
  });
  assert.equal(times.length, 3);
});

// specs/web-fetch.md#retries: a Retry-After of seconds sets the wait.
test("retries: a 429 with Retry-After 1 waits at least 1 s", async (t) => {
  const server = await startServer(t);
  const times = sequence(server, "/doc", [status(429, { "retry-after": "1" }), ok]);
  const result = await call(await tempDir(t), { url: `${server.origin}/doc` }, { limits: FAST });
  assert.equal(result.details.status, "fetched");
  const [first = 0, second = 0] = times;
  assert.ok(second - first >= 1000, `retried after ${second - first} ms`);
});

// specs/web-fetch.md#retries: an IMF-fixdate is a valid Retry-After; past the deadline, no retry.
test("retries: a Retry-After IMF-fixdate an hour ahead fails after one attempt, naming its delay", async (t) => {
  const server = await startServer(t);
  const cwd = await tempDir(t);
  const before = Date.now();
  // A whole second, so the header states it exactly.
  const at = Math.ceil(before / 1000) * 1000 + 3_600_000;
  const date = new Date(at).toUTCString();
  const times = sequence(server, "/doc", [status(429, { "retry-after": date }), ok]);
  const error: unknown = await call(cwd, { url: `${server.origin}/doc` }, { limits: FAST }).catch(
    (caught: unknown) => caught,
  );
  const after = Date.now();
  assert.ok(error instanceof Error);
  const match = new RegExp(
    `^WebFetch: HTTP 429 from ${server.origin}/doc \\(Retry-After (\\d+) s\\)$`,
  ).exec(error.message);
  assert.ok(match !== null, error.message);
  // The delay is the date minus the time it was parsed, between `before` and `after`.
  const delay = Number(match[1]);
  assert.ok(delay >= Math.ceil((at - after) / 1000), `delay ${delay}`);
  assert.ok(delay <= Math.ceil((at - before) / 1000), `delay ${delay}`);
  assert.equal(times.length, 1);
});

// specs/web-fetch.md#retries: the obsolete date forms are not valid and are ignored.
test("retries: a Retry-After in asctime form is ignored, and the backoff applies", async (t) => {
  const server = await startServer(t);
  const times = sequence(server, "/doc", [
    status(429, { "retry-after": "Sun Nov  6 08:49:37 2094" }),
    ok,
  ]);
  const result = await call(await tempDir(t), { url: `${server.origin}/doc` }, { limits: FAST });
  assert.equal(result.details.status, "fetched");
  assert.equal(times.length, 2);
});

// specs/web-fetch.md#retries: seconds above 9007199254740991 are not valid and are ignored.
test("retries: a Retry-After of seconds above 9007199254740991 is ignored; that number is valid", async (t) => {
  const server = await startServer(t);
  const cwd = await tempDir(t);
  for (const value of ["9007199254740992", "9".repeat(400)]) {
    const times = sequence(server, `/n${value.length}`, [
      status(429, { "retry-after": value }),
      ok,
    ]);
    const result = await call(cwd, { url: `${server.origin}/n${value.length}` }, { limits: FAST });
    assert.equal(result.details.status, "fetched", value);
    assert.equal(times.length, 2, value);
  }
  sequence(server, "/max", [status(429, { "retry-after": "9007199254740991" }), ok]);
  await assert.rejects(call(cwd, { url: `${server.origin}/max` }, { limits: FAST }), {
    message: `WebFetch: HTTP 429 from ${server.origin}/max (Retry-After 9007199254740991 s)`,
  });
});

// specs/web-fetch.md#retries: a Retry-After that ends past the deadline makes no retry.
test("retries: a Retry-After of 3600 s past the deadline fails after one attempt", async (t) => {
  const server = await startServer(t);
  const times = sequence(server, "/doc", [status(429, { "retry-after": "3600" }), ok]);
  await assert.rejects(call(await tempDir(t), { url: `${server.origin}/doc` }, { limits: FAST }), {
    message: `WebFetch: HTTP 429 from ${server.origin}/doc (Retry-After 3600 s)`,
  });
  assert.equal(times.length, 1);
});

// specs/web-fetch.md#timeout-and-cap: a retry wait above 2147483647 ms is awaited in steps.
test("retries: a wait above 2147483647 ms is not ended early, and ends at its time", async (t) => {
  const server = await startServer(t);
  const seconds = 2_147_484;
  const times = sequence(server, "/doc", [
    (res) =>
      res
        .writeHead(429, { "retry-after": String(seconds), "content-type": "application/json" })
        .end(),
    (res) => {
      res.writeHead(200, { "content-type": "application/json" });
      res.end('{"ok":true}');
    },
  ]);
  t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
  let atRetry: () => void = () => {};
  const waiting = new Promise<void>((reached) => {
    atRetry = reached;
  });
  const onUpdate = (update: { details: WebFetchProgress }) => {
    if (update.details.stage === "retry") atRetry();
  };
  const pending = call(
    await tempDir(t),
    { url: `${server.origin}/doc`, timeout: 10_000_000 },
    { limits: FAST, onUpdate },
  );
  await waiting;
  // The wait is armed once the stage's work starts, after its progress update.
  await new Promise((later) => setImmediate(later));
  t.mock.timers.tick(2_147_483_647);
  await new Promise((later) => setImmediate(later));
  await new Promise((later) => setImmediate(later));
  assert.equal(times.length, 1, "no retry before the wait ends");
  t.mock.timers.tick(seconds * 1000 - 2_147_483_647);
  const result = await pending;
  assert.equal(result.details.status, "fetched");
  assert.equal(times.length, 2);
});

// specs/web-fetch.md#retries: a connection reset is retried; its code is the cause.
test("retries: a connection reset, then a 200, is fetched", async (t) => {
  const server = await startServer(t);
  sequence(server, "/doc", [reset, ok]);
  const { updates, onUpdate } = recorder();
  const result = await call(
    await tempDir(t),
    { url: `${server.origin}/doc` },
    { limits: FAST, onUpdate },
  );
  assert.equal(result.details.status, "fetched");
  assert.equal(result.details.attempts, 2);
  const retry = updates.find((update) => update.details.stage === "retry");
  assert.equal(retry?.details.cause, "ECONNRESET");
});

// specs/web-fetch.md#retries: the bound of `request` makes a retry.
test("retries: a hop that sends no headers past request, then a 200, is fetched", async (t) => {
  const server = await startServer(t);
  sequence(server, "/doc", [() => {}, ok]);
  const { updates, onUpdate } = recorder();
  const result = await call(
    await tempDir(t),
    { url: `${server.origin}/doc` },
    { limits: { ...FAST, idle: SECOND_IDLE }, onUpdate },
  );
  assert.equal(result.details.status, "fetched");
  assert.equal(result.details.attempts, 2);
  const retry = updates.find((update) => update.details.stage === "retry");
  assert.equal(retry?.details.cause, "timed out in request");
});

// specs/web-fetch.md#retries: the bound of `body` before the body's first byte makes a retry.
test("retries: a hop that sends its headers and no body byte past body, then a 200, is fetched", async (t) => {
  const server = await startServer(t);
  sequence(server, "/doc", [
    (res) => {
      res.writeHead(200, { "content-type": "text/markdown" });
      res.flushHeaders();
    },
    ok,
  ]);
  const { updates, onUpdate } = recorder();
  const result = await call(
    await tempDir(t),
    { url: `${server.origin}/doc` },
    { limits: { ...FAST, idle: SECOND_IDLE }, onUpdate },
  );
  assert.equal(result.details.status, "fetched");
  assert.equal(result.details.attempts, 2);
  const retry = updates.find((update) => update.details.stage === "retry");
  assert.equal(retry?.details.cause, "timed out in body");
});

// specs/web-fetch.md#retries: a failed response's body is discarded and its connection closed.
test("retries: a failed response's connection is closed before the server sends its body", async (t) => {
  const server = await startServer(t);
  const chunk = Buffer.alloc(64 * 1024, 0x61);
  const chunks = 512;
  let closed: (finished: boolean) => void = () => {};
  const ended = new Promise<boolean>((done) => {
    closed = done;
  });
  server.route("/doc", (_req, res) => {
    res.writeHead(404, {
      "content-type": "text/plain",
      "content-length": String(chunk.length * chunks),
    });
    res.on("close", () => closed(res.writableFinished));
    let sent = 0;
    const pump = (): void => {
      while (sent < chunks) {
        sent += 1;
        if (!res.write(chunk)) {
          res.once("drain", pump);
          return;
        }
      }
      res.end();
    };
    pump();
  });
  await assert.rejects(call(await tempDir(t), { url: `${server.origin}/doc` }), /HTTP 404/);
  assert.equal(await ended, false, "the client closed the connection before the 32 MiB body ended");
});

// specs/web-fetch.md#retries: a resolution error of code EAI_AGAIN is retried.
test("retries: a resolution failing with EAI_AGAIN, then answering, is fetched", async (t) => {
  const server = await startServer(t);
  server.route("/doc", (_req, res) => ok(res));
  const port = new URL(server.origin).port;
  let lookups = 0;
  const resolve = async (host: string) => {
    lookups += 1;
    if (lookups === 1) {
      throw Object.assign(new Error(`getaddrinfo EAI_AGAIN ${host}`), { code: "EAI_AGAIN" });
    }
    return ["127.0.0.1"];
  };
  const result = await call(
    await tempDir(t),
    { url: `http://docs.example:${port}/doc` },
    { limits: FAST, resolve },
  );
  assert.equal(result.details.status, "fetched");
  assert.equal(lookups, 2);
});

// specs/web-fetch.md#retries: a retry starts again from the canonical URL.
test("retries: a redirect followed by a 503 is retried from the canonical URL", async (t) => {
  const server = await startServer(t);
  sequence(server, "/start", [(res) => res.writeHead(302, { location: "/end" }).end()]);
  sequence(server, "/end", [status(503), ok]);
  const result = await call(await tempDir(t), { url: `${server.origin}/start` }, { limits: FAST });
  assert.equal(result.details.status, "fetched");
  assert.deepEqual(
    server.requests.map((req) => req.url),
    ["/start", "/end", "/start", "/end"],
  );
});

// specs/web-fetch.md#retries: every other failure ends the call without a retry.
test("retries: a 404 and a 500 fail after one attempt", async (t) => {
  const server = await startServer(t);
  const cwd = await tempDir(t);
  for (const code of [404, 500]) {
    const times = sequence(server, `/s${code}`, [status(code)]);
    await assert.rejects(call(cwd, { url: `${server.origin}/s${code}` }, { limits: FAST }), {
      message: `WebFetch: HTTP ${code} from ${server.origin}/s${code}`,
    });
    assert.equal(times.length, 1);
  }
});

test("retries: a refused address and an unknown host fail after one attempt", async (t) => {
  const cwd = await tempDir(t);
  let lookups = 0;
  const privateHost = async () => {
    lookups += 1;
    return ["10.0.0.7"];
  };
  await assert.rejects(
    call(cwd, { url: "https://intranet.example/" }, { limits: FAST, resolve: privateHost }),
    {
      message:
        "WebFetch: refused https://intranet.example/: intranet.example is a private address (10.0.0.7)",
    },
  );
  assert.equal(lookups, 1);
  lookups = 0;
  const unknown = async (host: string) => {
    lookups += 1;
    throw Object.assign(new Error(`getaddrinfo ENOTFOUND ${host}`), { code: "ENOTFOUND" });
  };
  await assert.rejects(
    call(cwd, { url: "https://nowhere.example/" }, { limits: FAST, resolve: unknown }),
    {
      message:
        "WebFetch: cannot resolve nowhere.example: ENOTFOUND: getaddrinfo ENOTFOUND nowhere.example",
    },
  );
  assert.equal(lookups, 1);
});

// specs/web-fetch.md#responses: the code comes from the first coded error of the cause chain.
test("retries: a network error's text carries its code, not fetch failed alone", async (t) => {
  const server = await startServer(t);
  sequence(server, "/doc", [reset]);
  const error: unknown = await call(
    await tempDir(t),
    { url: `${server.origin}/doc` },
    { limits: FAST },
  ).catch((caught: unknown) => caught);
  assert.ok(error instanceof Error);
  assert.match(
    error.message,
    new RegExp(
      `^WebFetch: fetching ${server.origin}/doc failed: ECONNRESET: .+ \\(after 3 attempts\\)$`,
    ),
  );
  const cause = new Error("fetch failed", {
    cause: Object.assign(new Error("connect ECONNREFUSED"), { code: "ECONNREFUSED" }),
  });
  const failing = async () => {
    throw cause;
  };
  await assert.rejects(
    call(await tempDir(t), { url: "https://down.example/" }, { limits: FAST, resolve: failing }),
    (caught: Error) =>
      caught.message.startsWith(
        "WebFetch: cannot resolve down.example: ECONNREFUSED: connect ECONNREFUSED",
      ),
  );
});

// specs/web-fetch.md#timeout-and-cap: the abort signal during the wait cancels the call.
test("retries: the abort signal during the wait ends the call with WebFetch: cancelled", async (t) => {
  const server = await startServer(t);
  sequence(server, "/doc", [status(503), ok]);
  const controller = new AbortController();
  let abortedAt = 0;
  const onUpdate = (update: { details: WebFetchProgress }) => {
    if (update.details.stage !== "retry") return;
    abortedAt = performance.now();
    controller.abort();
  };
  await assert.rejects(
    call(
      await tempDir(t),
      { url: `${server.origin}/doc` },
      { limits: { backoff: 10_000 }, onUpdate, signal: controller.signal },
    ),
    { message: "WebFetch: cancelled" },
  );
  assert.ok(abortedAt > 0, "the retry stage started");
  assert.ok(performance.now() - abortedAt < 1000);
});
