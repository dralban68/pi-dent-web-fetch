/**
 * The workers' `execArgv` from `PI_DENT_WORKER_EXECARGV` (specs/web-fetch.md#extraction-worker): read at
 * each start, a JSON array of strings used unchanged, and any other value a start failure that is not
 * recorded for the process.
 */

import assert from "node:assert/strict";
import { test } from "node:test";

import { startWorker, workerExecArgv, type WorkerStart } from "../lib/extract-worker.ts";

const VARIABLE = "PI_DENT_WORKER_EXECARGV";

/** A worker that posts `ready`, then the `execArgv` it runs with. */
const REPORT_ENTRY = new URL(
  `data:text/javascript,${encodeURIComponent(
    [
      'import { parentPort } from "node:worker_threads";',
      'parentPort.postMessage({ type: "ready" });',
      'parentPort.postMessage({ type: "flags", execArgv: process.execArgv });',
    ].join("\n"),
  )}`,
);

function isStrings(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((item) => typeof item === "string");
}

// specs/web-fetch.md#extraction-worker
test("5.10 workerExecArgv is empty when the variable is unset, empty or blank", () => {
  assert.deepEqual(workerExecArgv({}), []);
  assert.deepEqual(workerExecArgv({ [VARIABLE]: "" }), []);
  assert.deepEqual(workerExecArgv({ [VARIABLE]: "  \n" }), []);
});

// specs/web-fetch.md#extraction-worker
test("5.10 workerExecArgv is the JSON array of strings, in order and unchanged", () => {
  assert.deepEqual(workerExecArgv({ [VARIABLE]: '["--a","--b=1"]' }), ["--a", "--b=1"]);
});

// specs/web-fetch.md#extraction-worker
test("5.10 workerExecArgv throws naming the variable for invalid JSON", () => {
  assert.throws(() => workerExecArgv({ [VARIABLE]: "nope" }), {
    message: /^PI_DENT_WORKER_EXECARGV must be a JSON array of strings: /,
  });
});

// specs/web-fetch.md#extraction-worker
test("5.10 workerExecArgv throws naming the variable for an array holding a non-string", () => {
  assert.throws(() => workerExecArgv({ [VARIABLE]: '["x",1]' }), {
    message:
      "PI_DENT_WORKER_EXECARGV must be a JSON array of strings: got an array with a non-string element",
  });
});

// specs/web-fetch.md#extraction-worker
test("5.10 workerExecArgv throws naming the variable for a value that is not an array", () => {
  assert.throws(() => workerExecArgv({ [VARIABLE]: "{}" }), {
    message: "PI_DENT_WORKER_EXECARGV must be a JSON array of strings: got an object",
  });
});

/** Starts a worker from `REPORT_ENTRY` with `env`; it settles with the start or with the first report. */
function start(
  env: Readonly<Record<string, string | undefined>>,
): Promise<{ start: WorkerStart; flags?: readonly string[] }> {
  return new Promise((resolve, reject) => {
    const result = startWorker(
      REPORT_ENTRY,
      "test worker",
      {
        message(message) {
          const flags =
            typeof message === "object" && message !== null && "execArgv" in message
              ? message.execArgv
              : undefined;
          if (isStrings(flags)) resolve({ start: result, flags });
          else reject(new Error("unexpected message"));
        },
        failed: (reason) => reject(new Error(reason)),
        unavailable: (reason) => reject(new Error(reason)),
      },
      { env },
    );
    if ("unavailable" in result) resolve({ start: result });
  });
}

// specs/web-fetch.md#extraction-worker
test("5.10 a start with an invalid variable is unavailable, not recorded, and a valid one starts a worker", async (t) => {
  const bad = await start({ [VARIABLE]: "nope" });
  assert.ok("unavailable" in bad.start, "the start is unavailable");
  assert.match(bad.start.unavailable, /PI_DENT_WORKER_EXECARGV/);

  const good = await start({ [VARIABLE]: '["--no-warnings"]' });
  if ("unavailable" in good.start) {
    throw new Error(`the next start is refused: ${good.start.unavailable}`);
  }
  const worker = good.start;
  t.after(() => worker.stop());
  assert.deepEqual(good.flags, ["--no-warnings"]);
});
