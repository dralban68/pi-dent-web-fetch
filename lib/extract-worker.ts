/**
 * Runs the extraction of specs/web-fetch.md#extraction-worker and its fallback in a worker thread,
 * so that the thread of `execute` stays free and a pathological page is stopped at its bound. The
 * worker is the same code as the in-thread extraction, loaded from `extract-worker-entry.ts`
 * through the plain JavaScript entry `extract-worker.mjs` (specs/web-fetch.md#package); the
 * fallback gets a new worker of its own, so the extraction it replaces cannot run alongside it.
 * A worker that cannot start runs its work in this thread instead, for the rest of the process.
 */

import { Worker } from "node:worker_threads";

import { decodeBody, type ContentKind } from "./decode.ts";
import type { Extracted } from "./extract.ts";
import { fallbackText, type FallbackKind } from "./fallback.ts";
import { errorMessage } from "./errors.ts";
import { stepTimer } from "./timer.ts";

/** The extraction of a body (specs/web-fetch.md#content): the worker decodes it, then extracts. */
export interface ExtractRequest {
  readonly kind: ContentKind;
  readonly body: Uint8Array;
  readonly contentType: string | null;
  readonly finalUrl: string;
}

/** The fallback of a body whose extraction worker was stopped (specs/web-fetch.md#extraction-worker). */
export interface FallbackRequest {
  readonly kind: FallbackKind;
  readonly body: Uint8Array;
  readonly contentType: string | null;
}

/** A worker's entry module: a file URL or a path (specs/web-fetch.md#test-seam, `workers`). */
export type WorkerEntry = string | URL;

export interface ExtractWorkerOptions {
  /** Stops the worker and settles with `aborted`. */
  readonly signal?: AbortSignal | undefined;
  /** Stops the worker and settles with `timeout` after this many milliseconds (`Infinity` for none). */
  readonly timeoutMs: number;
  /** The test seam of specs/web-fetch.md#test-seam: the worker's work never ends, so it is stopped at its bound. */
  readonly stall?: boolean;
  /** The test seam of specs/web-fetch.md#test-seam: the entry the worker starts from. */
  readonly entry?: WorkerEntry | undefined;
}

/** What one worker settles with: its result, why the host stopped it, or why it could not start. */
export type WorkerSettled<T> =
  | { readonly outcome: "done"; readonly value: T }
  | { readonly outcome: "timeout" }
  | { readonly outcome: "aborted" }
  | { readonly outcome: "unavailable"; readonly reason: string };

/** `unavailable`, when present, is why the work ran in this thread (specs/web-fetch.md#extraction-worker). */
export type WorkerExtraction =
  | { readonly outcome: "done"; readonly extracted: Extracted; readonly unavailable?: string }
  | { readonly outcome: "timeout" }
  | { readonly outcome: "aborted" };

export type WorkerFallback =
  | {
      readonly outcome: "done";
      readonly text: string;
      readonly notices: readonly string[];
      readonly unavailable?: string;
    }
  | { readonly outcome: "timeout" }
  | { readonly outcome: "aborted" };

interface WorkerMessage {
  readonly type: string;
  readonly extracted?: unknown;
  readonly text?: unknown;
  readonly notices?: unknown;
  readonly message?: unknown;
}

const ENTRY = new URL("./extract-worker.mjs", import.meta.url);

/** specs/web-fetch.md#extraction-worker: the notice of an extraction or fallback run in this thread. */
export const noticeInThread = (reason: string): string =>
  `Extraction ran in the tool's thread: workers are unavailable (${reason}); a slow page can delay the session.`;

/**
 * The entries found unavailable for a cause that cannot change within the process, with the
 * reason (specs/web-fetch.md#extraction-worker).
 */
const unavailableEntries = new Map<string, string>();

/** The codes of an error before `ready` that no later start can avoid (specs/web-fetch.md#extraction-worker). */
const LASTING_CODES = new Set([
  "ERR_MODULE_NOT_FOUND",
  "ERR_UNSUPPORTED_NODE_MODULES_TYPE_STRIPPING",
  "ERR_UNKNOWN_FILE_EXTENSION",
  "ERR_WORKER_PATH",
  "ERR_WORKER_INVALID_EXEC_ARGV",
  "ERR_INVALID_ARG_VALUE",
]);

function lasting(error: unknown): boolean {
  if (error instanceof SyntaxError) return true;
  if (typeof error !== "object" || error === null || !("code" in error)) return false;
  return typeof error.code === "string" && LASTING_CODES.has(error.code);
}

export interface WorkerHandlers {
  /** A message the worker posted after `ready`. */
  readonly message: (message: unknown) => void;
  /** The worker emitted an error or exited after `ready`. */
  readonly failed: (reason: string) => void;
  /** The worker emitted an error, exited or posted another message before `ready`; it is stopped. */
  readonly unavailable: (reason: string) => void;
}

/** The `workerData` of an extraction or fallback worker: what its entry loads before `ready`. */
export interface WorkerData {
  readonly preload?: "extract";
}

/** What a worker is started with besides its entry. */
export interface WorkerStartOptions {
  /** The worker's `workerData`. */
  readonly workerData?: unknown;
  /** The environment `PI_DENT_WORKER_EXECARGV` is read from: a test seam, `process.env` by default. */
  readonly env?: Readonly<Record<string, string | undefined>> | undefined;
}

/** A started worker and the stop that terminates it without counting as a failure; or why none started. */
export type WorkerStart =
  | { readonly worker: Worker; readonly stop: () => void }
  | { readonly unavailable: string };

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** The variable that gives the workers' `execArgv` (specs/web-fetch.md#extraction-worker). */
const EXEC_ARGV_VARIABLE = "PI_DENT_WORKER_EXECARGV";

/** A value of `PI_DENT_WORKER_EXECARGV` that is not a JSON array of strings. */
class WorkerExecArgvError extends Error {}

function isStringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((item) => typeof item === "string");
}

function describe(value: unknown): string {
  if (value === null) return "null";
  if (Array.isArray(value)) return "an array with a non-string element";
  if (typeof value === "object") return "an object";
  return `a ${typeof value}`;
}

/**
 * The `execArgv` of a worker, read from `PI_DENT_WORKER_EXECARGV` of `env`
 * (specs/web-fetch.md#extraction-worker): none when it is unset or blank, else the JSON array of
 * strings it holds. Any other value throws an error naming the variable.
 */
export function workerExecArgv(
  env: Readonly<Record<string, string | undefined>> = process.env,
): string[] {
  const raw = env[EXEC_ARGV_VARIABLE];
  if (raw === undefined || raw.trim() === "") return [];
  const prefix = `${EXEC_ARGV_VARIABLE} must be a JSON array of strings: `;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (error) {
    throw new WorkerExecArgvError(`${prefix}${errorMessage(error)}`);
  }
  if (!isStringArray(parsed)) throw new WorkerExecArgvError(`${prefix}got ${describe(parsed)}`);
  return parsed;
}

/**
 * Starts a worker from `entry` (specs/web-fetch.md#extraction-worker). An entry recorded as
 * unavailable earlier in the process starts nothing, and neither does one whose construction
 * throws; one that emits an error, exits or posts another message before it posts
 * `{ type: "ready" }` calls `unavailable`. A construction that throws and an error of a lasting
 * cause record the entry as unavailable for the process. `name` names the worker in the reason of
 * an exit after `ready`.
 */
export function startWorker(
  entry: WorkerEntry,
  name: string,
  handlers: WorkerHandlers,
  options: WorkerStartOptions = {},
): WorkerStart {
  const key = String(entry);
  const known = unavailableEntries.get(key);
  if (known !== undefined) return { unavailable: known };
  let worker: Worker;
  try {
    worker = new Worker(entry, {
      execArgv: workerExecArgv(options.env),
      workerData: options.workerData,
    });
  } catch (error) {
    const reason = errorMessage(error);
    // Why: the environment may change, so an error of PI_DENT_WORKER_EXECARGV is not recorded.
    if (!(error instanceof WorkerExecArgvError)) unavailableEntries.set(key, reason);
    return { unavailable: reason };
  }
  let ready = false;
  // Set once the host stops the worker or it failed: later events are of no interest.
  let over = false;
  const end = (reason: string, record = false): void => {
    if (over) return;
    over = true;
    if (ready) {
      handlers.failed(reason);
      return;
    }
    if (record) unavailableEntries.set(key, reason);
    // A worker that posted another message before `ready` may still run.
    void worker.terminate();
    handlers.unavailable(reason);
  };
  worker.on("message", (message: unknown) => {
    if (over) return;
    if (ready) handlers.message(message);
    else if (isRecord(message) && message.type === "ready") ready = true;
    else end("the worker sent a message before it was ready");
  });
  worker.on("error", (error: unknown) => end(errorMessage(error), lasting(error)));
  worker.on("exit", (code: number) =>
    end(
      ready
        ? `the ${name} exited with code ${code}`
        : `the worker exited with code ${code} before it was ready`,
    ),
  );
  const stop = (): void => {
    over = true;
    // The promise of terminate is not awaited, so the caller settles at once.
    void worker.terminate();
  };
  return { worker, stop };
}

function bufferOf(bytes: Uint8Array): Buffer {
  return Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
}

/** The body's text and the notice of specs/web-fetch.md#character-decoding, when there is one. */
function decode(bytes: Uint8Array, contentType: string | null, kind: ContentKind) {
  const result = decodeBody(bufferOf(bytes), contentType, kind);
  return { text: result.text, notices: result.notice === undefined ? [] : [result.notice] };
}

/** The work of an extraction worker: decoding, then the extraction, on whichever thread runs it. */
export async function extractBody(request: ExtractRequest): Promise<Extracted> {
  // The extraction's modules are loaded only for an extraction, so a fallback worker starts at once.
  const { extract } = await import("./extract.ts");
  const body = decode(request.body, request.contentType, request.kind);
  const extracted = extract(request.kind, body.text, request.finalUrl);
  return { ...extracted, notices: [...body.notices, ...extracted.notices] };
}

/** The work of a fallback worker: decoding, then the fallback, on whichever thread runs it. */
export function fallbackBody(request: FallbackRequest): { text: string; notices: string[] } {
  const body = decode(request.body, request.contentType, request.kind);
  return { text: fallbackText(request.kind, body.text), notices: body.notices };
}

function isExtracted(value: unknown): value is Extracted {
  if (!isRecord(value)) return false;
  const notices = value.notices;
  return (
    typeof value.markdown === "string" &&
    (value.title === null || typeof value.title === "string") &&
    Array.isArray(notices) &&
    notices.every((notice) => typeof notice === "string")
  );
}

function isNotices(value: unknown): value is readonly string[] {
  return Array.isArray(value) && value.every((notice) => typeof notice === "string");
}

function isWorkerMessage(value: unknown): value is WorkerMessage {
  if (!isRecord(value) || typeof value.type !== "string") return false;
  return value.type === "done" || value.type === "fallback" || value.type === "error";
}

/**
 * Runs one worker for `request` and settles with its `done` value, with `timeout` when the worker is
 * stopped at `timeoutMs`, with `aborted` when `signal` fires, or with `unavailable` when the worker
 * cannot start; the worker is terminated in each case. A worker that throws or exits on its own
 * after it was ready rejects with an `Error` naming the reason (specs/web-fetch.md#extraction-worker).
 */
export function runInWorker<T>(
  request: object,
  options: ExtractWorkerOptions,
  readDone: (message: WorkerMessage) => T | undefined,
  workerData?: WorkerData,
): Promise<WorkerSettled<T>> {
  if (!(options.timeoutMs >= 0)) {
    return Promise.reject(new RangeError("timeoutMs must be a number of 0 or more"));
  }
  const { signal } = options;
  if (signal?.aborted === true) return Promise.resolve({ outcome: "aborted" });

  return new Promise<WorkerSettled<T>>((resolve, reject) => {
    let cancelTimer: (() => void) | undefined;
    let stopWorker: (() => void) | undefined;
    let settled = false;

    const finish = (action: () => void): void => {
      if (settled) return;
      settled = true;
      cancelTimer?.();
      signal?.removeEventListener("abort", onAbort);
      // Stopping interrupts a synchronous extraction.
      stopWorker?.();
      action();
    };
    const onAbort = (): void => finish(() => resolve({ outcome: "aborted" }));
    const failed = (message: string): void => finish(() => reject(new Error(message)));

    const started = startWorker(
      options.entry ?? ENTRY,
      "extraction worker",
      {
        message(message) {
          if (!isWorkerMessage(message)) {
            failed("the extraction worker sent an unknown message");
          } else if (message.type === "error") {
            failed(typeof message.message === "string" ? message.message : "the extraction failed");
          } else {
            const value = readDone(message);
            if (value === undefined) failed("the extraction worker sent a malformed result");
            else finish(() => resolve({ outcome: "done", value }));
          }
        },
        failed,
        unavailable: (reason) => finish(() => resolve({ outcome: "unavailable", reason })),
      },
      { workerData },
    );
    if ("unavailable" in started) {
      resolve({ outcome: "unavailable", reason: started.unavailable });
      return;
    }
    stopWorker = started.stop;
    if (Number.isFinite(options.timeoutMs)) {
      cancelTimer = stepTimer(options.timeoutMs, () =>
        finish(() => resolve({ outcome: "timeout" })),
      );
    }
    signal?.addEventListener("abort", onAbort, { once: true });
    // specs/web-fetch.md#test-seam: a stalled worker gets no work, so it is stopped at its bound.
    if (options.stall !== true) started.worker.postMessage(request);
  });
}

/**
 * Extracts `request` in a worker thread (specs/web-fetch.md#extraction-worker): the extraction a
 * worker returns is the one the same input gives on any thread. When the worker is unavailable, the
 * extraction runs in this thread, and `unavailable` says why.
 */
export async function extractInWorker(
  request: ExtractRequest,
  options: ExtractWorkerOptions,
): Promise<WorkerExtraction> {
  // The extraction worker loads the extraction's modules before `ready`; a fallback worker does not.
  const settled = await runInWorker(
    { type: "extract", ...request },
    options,
    (message) =>
      message.type === "done" && isExtracted(message.extracted) ? message.extracted : undefined,
    { preload: "extract" },
  );
  if (settled.outcome === "unavailable") {
    return { outcome: "done", extracted: await extractBody(request), unavailable: settled.reason };
  }
  if (settled.outcome !== "done") return settled;
  return { outcome: "done", extracted: settled.value };
}

/**
 * Computes the fallback of `request` in a new worker thread, under the bound its host gives it
 * (specs/web-fetch.md#extraction-worker): it is stopped like the extraction worker. When the worker
 * is unavailable, the fallback runs in this thread, and `unavailable` says why.
 */
export async function fallbackInWorker(
  request: FallbackRequest,
  options: ExtractWorkerOptions,
): Promise<WorkerFallback> {
  const settled = await runInWorker({ type: "fallback", ...request }, options, (message) =>
    message.type === "fallback" && typeof message.text === "string" && isNotices(message.notices)
      ? { text: message.text, notices: message.notices }
      : undefined,
  );
  if (settled.outcome === "unavailable") {
    return { outcome: "done", ...fallbackBody(request), unavailable: settled.reason };
  }
  if (settled.outcome !== "done") return settled;
  return { outcome: "done", text: settled.value.text, notices: settled.value.notices };
}
