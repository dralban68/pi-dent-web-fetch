/**
 * The extraction worker's entry (specs/web-fetch.md#extraction-worker): posts `ready` once loaded,
 * then decodes a body and runs either the extraction or, for a worker stopped at its bound, its
 * fallback, for each request the host posts; it posts back its result or the reason it threw.
 * Loaded through jiti by `extract-worker.mjs`, the worker thread `extract-worker.ts` starts; the
 * host stops the thread at its bound.
 */

import { parentPort } from "node:worker_threads";

import type { ContentKind } from "./decode.ts";
import { errorMessage } from "./errors.ts";
import { extractBody, fallbackBody } from "./extract-worker.ts";
import type { FallbackKind } from "./fallback.ts";

if (parentPort === null) throw new Error("extract-worker-entry must run as a worker thread");

const port = parentPort;

/** A request as the host posts it: a `Buffer` arrives as a `Uint8Array` of the worker's own heap. */
type WorkerRequest =
  | {
      readonly type: "extract";
      readonly kind: ContentKind;
      readonly body: Uint8Array;
      readonly contentType: string | null;
      readonly finalUrl: string;
    }
  | {
      readonly type: "fallback";
      readonly kind: FallbackKind;
      readonly body: Uint8Array;
      readonly contentType: string | null;
    };

port.on("message", (request: WorkerRequest) => {
  void work(request).catch((error: unknown) => {
    port.postMessage({ type: "error", message: errorMessage(error) });
  });
});
port.postMessage({ type: "ready" });

async function work(request: WorkerRequest): Promise<void> {
  if (request.type === "fallback") {
    port.postMessage({ type: "fallback", ...fallbackBody(request) });
    return;
  }
  port.postMessage({ type: "done", extracted: await extractBody(request) });
}
