/**
 * Runs the extraction of specs/web-fetch.md#extraction-worker in a worker thread, so that the
 * thread of `execute` stays free and a pathological page is stopped at its bound. The worker
 * is the same code as the in-thread `extract`, loaded from `extract-worker-entry.ts`.
 */

import { Worker } from "node:worker_threads";

import type { ContentKind } from "./decode.ts";
import type { Extracted } from "./extract.ts";
import { errorMessage } from "./errors.ts";

export type WorkerExtraction =
  | { readonly outcome: "done"; readonly extracted: Extracted }
  | { readonly outcome: "timeout" }
  | { readonly outcome: "aborted" };

export interface ExtractWorkerOptions {
  /** Stops the worker and settles with `aborted`. */
  readonly signal?: AbortSignal | undefined;
  /** Stops the worker and settles with `timeout` after this many milliseconds (`Infinity` for none). */
  readonly timeoutMs: number;
}

type WorkerMessage =
  | { readonly type: "done"; readonly extracted: unknown }
  | { readonly type: "error"; readonly message: string };

const ENTRY = new URL("./extract-worker-entry.ts", import.meta.url);

function isExtracted(value: unknown): value is Extracted {
  if (typeof value !== "object" || value === null) return false;
  if (!("markdown" in value && "title" in value && "notices" in value)) return false;
  return (
    typeof value.markdown === "string" &&
    (value.title === null || typeof value.title === "string") &&
    Array.isArray(value.notices) &&
    value.notices.every((notice) => typeof notice === "string")
  );
}

function isWorkerMessage(value: unknown): value is WorkerMessage {
  if (typeof value !== "object" || value === null || !("type" in value)) return false;
  return value.type === "done" || value.type === "error";
}

/**
 * Extracts `text` of `kind` in a worker thread (specs/web-fetch.md#extraction-worker). Settles
 * with `done` and the extraction, with `timeout` when the worker is stopped at `timeoutMs`, or
 * with `aborted` when `signal` fires; the worker is terminated in each case. A worker that throws,
 * exits on its own or cannot start rejects with an `Error` naming the reason.
 */
export function extractInWorker(
  kind: ContentKind,
  text: string,
  finalUrl: string,
  options: ExtractWorkerOptions,
): Promise<WorkerExtraction> {
  if (!(options.timeoutMs >= 0)) {
    return Promise.reject(new RangeError("timeoutMs must be a number of 0 or more"));
  }
  const { signal } = options;
  if (signal?.aborted === true) return Promise.resolve({ outcome: "aborted" });

  return new Promise<WorkerExtraction>((resolve, reject) => {
    const worker = new Worker(ENTRY);
    let timer: NodeJS.Timeout | undefined;
    let settled = false;

    const finish = (action: () => void): void => {
      if (settled) return;
      settled = true;
      if (timer !== undefined) clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
      // Terminating interrupts a synchronous extraction; the promise of terminate is not awaited,
      // so the call settles at once.
      void worker.terminate();
      action();
    };
    const onAbort = (): void => finish(() => resolve({ outcome: "aborted" }));

    if (Number.isFinite(options.timeoutMs)) {
      timer = setTimeout(() => finish(() => resolve({ outcome: "timeout" })), options.timeoutMs);
    }
    signal?.addEventListener("abort", onAbort, { once: true });

    worker.on("message", (message: unknown) => {
      if (!isWorkerMessage(message)) {
        finish(() => reject(new Error("the extraction worker sent an unknown message")));
      } else if (message.type === "error") {
        finish(() => reject(new Error(message.message)));
      } else if (isExtracted(message.extracted)) {
        const extracted = message.extracted;
        finish(() => resolve({ outcome: "done", extracted }));
      } else {
        finish(() => reject(new Error("the extraction worker sent a malformed result")));
      }
    });
    worker.on("error", (error: unknown) => {
      finish(() => reject(new Error(errorMessage(error))));
    });
    worker.on("exit", (code: number) => {
      finish(() => reject(new Error(`the extraction worker exited with code ${code}`)));
    });
    worker.postMessage({ kind, text, finalUrl });
  });
}
