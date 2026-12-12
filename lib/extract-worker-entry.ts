/**
 * The extraction worker's entry (specs/web-fetch.md#extraction-worker): runs `extract` for each
 * request the host posts, and posts back its result or the reason it threw. Loaded by
 * `extract-worker.ts` as a worker thread; the host stops the thread at its bound.
 */

import { parentPort } from "node:worker_threads";

import type { ContentKind } from "./decode.ts";
import { extract } from "./extract.ts";
import { errorMessage } from "./errors.ts";

if (parentPort === null) throw new Error("extract-worker-entry must run as a worker thread");

const port = parentPort;

port.on("message", (request: { kind: ContentKind; text: string; finalUrl: string }) => {
  try {
    port.postMessage({
      type: "done",
      extracted: extract(request.kind, request.text, request.finalUrl),
    });
  } catch (error) {
    port.postMessage({ type: "error", message: errorMessage(error) });
  }
});
