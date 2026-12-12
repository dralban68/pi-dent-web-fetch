/**
 * Runs the extraction of specs/web-fetch.md#extraction-worker and its fallback in a worker thread,
 * so that the thread of `execute` stays free and a pathological page is stopped at its bound. The
 * worker is the same code as the in-thread extraction, loaded from `extract-worker-entry.ts`; the
 * fallback gets a new worker of its own, so the extraction it replaces cannot run alongside it.
 */

import { Worker } from "node:worker_threads";

import type { ContentKind } from "./decode.ts";
import type { Extracted } from "./extract.ts";
import type { FallbackKind } from "./fallback.ts";
import { errorMessage } from "./errors.ts";
import { stepTimer } from "./timer.ts";
import { typeStrippingOptions } from "./worker-options.ts";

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

export interface ExtractWorkerOptions {
  /** Stops the worker and settles with `aborted`. */
  readonly signal?: AbortSignal | undefined;
  /** Stops the worker and settles with `timeout` after this many milliseconds (`Infinity` for none). */
  readonly timeoutMs: number;
  /** The test seam of specs/web-fetch.md#test-seam: the worker's work never ends, so it is stopped at its bound. */
  readonly stall?: boolean;
}

/** What one worker settles with: its result, or why the host stopped it. */
export type WorkerSettled<T> =
  | { readonly outcome: "done"; readonly value: T }
  | { readonly outcome: "timeout" }
  | { readonly outcome: "aborted" };

export type WorkerExtraction =
  | { readonly outcome: "done"; readonly extracted: Extracted }
  | { readonly outcome: "timeout" }
  | { readonly outcome: "aborted" };

export type WorkerFallback =
  | { readonly outcome: "done"; readonly text: string; readonly notices: readonly string[] }
  | { readonly outcome: "timeout" }
  | { readonly outcome: "aborted" };

interface WorkerMessage {
  readonly type: string;
  readonly extracted?: unknown;
  readonly text?: unknown;
  readonly notices?: unknown;
  readonly message?: unknown;
}

const ENTRY = new URL("./extract-worker-entry.ts", import.meta.url);

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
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
 * stopped at `timeoutMs`, or with `aborted` when `signal` fires; the worker is terminated in each
 * case. A worker that throws, exits on its own or cannot start rejects with an `Error` naming the
 * reason (specs/web-fetch.md#extraction-worker).
 */
export function runInWorker<T>(
  request: object,
  options: ExtractWorkerOptions,
  readDone: (message: WorkerMessage) => T | undefined,
): Promise<WorkerSettled<T>> {
  if (!(options.timeoutMs >= 0)) {
    return Promise.reject(new RangeError("timeoutMs must be a number of 0 or more"));
  }
  const { signal } = options;
  if (signal?.aborted === true) return Promise.resolve({ outcome: "aborted" });

  return new Promise<WorkerSettled<T>>((resolve, reject) => {
    // specs/web-fetch.md#package: installed under node_modules, the entry loads through the
    // type-stripping hook, since a worker gets plain Node and not the host's loader.
    const worker = new Worker(ENTRY, typeStrippingOptions(ENTRY));
    let cancelTimer: (() => void) | undefined;
    let settled = false;

    const finish = (action: () => void): void => {
      if (settled) return;
      settled = true;
      cancelTimer?.();
      signal?.removeEventListener("abort", onAbort);
      // Terminating interrupts a synchronous extraction; the promise of terminate is not awaited,
      // so the call settles at once.
      void worker.terminate();
      action();
    };
    const onAbort = (): void => finish(() => resolve({ outcome: "aborted" }));
    const failed = (message: string): void => finish(() => reject(new Error(message)));

    if (Number.isFinite(options.timeoutMs)) {
      cancelTimer = stepTimer(options.timeoutMs, () =>
        finish(() => resolve({ outcome: "timeout" })),
      );
    }
    signal?.addEventListener("abort", onAbort, { once: true });

    worker.on("message", (message: unknown) => {
      if (!isWorkerMessage(message)) {
        failed("the extraction worker sent an unknown message");
      } else if (message.type === "error") {
        failed(typeof message.message === "string" ? message.message : "the extraction failed");
      } else {
        const value = readDone(message);
        if (value === undefined) failed("the extraction worker sent a malformed result");
        else finish(() => resolve({ outcome: "done", value }));
      }
    });
    worker.on("error", (error: unknown) => failed(errorMessage(error)));
    worker.on("exit", (code: number) => failed(`the extraction worker exited with code ${code}`));
    // specs/web-fetch.md#test-seam: a stalled worker gets no work, so it is stopped at its bound.
    if (options.stall !== true) worker.postMessage(request);
  });
}

/**
 * Extracts `request` in a worker thread (specs/web-fetch.md#extraction-worker): the extraction a
 * worker returns is the one the same input gives on any thread.
 */
export async function extractInWorker(
  request: ExtractRequest,
  options: ExtractWorkerOptions,
): Promise<WorkerExtraction> {
  const settled = await runInWorker({ type: "extract", ...request }, options, (message) =>
    message.type === "done" && isExtracted(message.extracted) ? message.extracted : undefined,
  );
  if (settled.outcome !== "done") return settled;
  return { outcome: "done", extracted: settled.value };
}

/**
 * Computes the fallback of `request` in a new worker thread, under the bound its host gives it
 * (specs/web-fetch.md#extraction-worker): it is stopped like the extraction worker.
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
  if (settled.outcome !== "done") return settled;
  return { outcome: "done", text: settled.value.text, notices: settled.value.notices };
}
