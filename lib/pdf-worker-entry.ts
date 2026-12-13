/**
 * The PDF worker's entry (specs/web-fetch.md#pdf, specs/web-fetch.md#extraction-worker): loads
 * PDF.js, posts `ready`, then reads the pages of each PDF the host posts, posting each page, then
 * `done` with the page count, or the reason it threw. Loaded through jiti by `pdf-worker.mjs`, the
 * worker thread `pdf.ts` starts; the host stops the thread at its bound.
 */

import { parentPort } from "node:worker_threads";

import { errorMessage } from "./errors.ts";
import { readPages } from "./pdf.ts";

if (parentPort === null) throw new Error("pdf-worker-entry must run as a worker thread");

const port = parentPort;

/** A request as the host posts it: a `Buffer` arrives as a `Uint8Array` of the worker's own heap. */
interface WorkerRequest {
  readonly bytes: Uint8Array;
  readonly pageLimit: number;
}

// PDF.js is loaded before the worker takes requests and posts `ready`, so a host where it does not
// load in a worker runs the extraction in the tool's thread (specs/web-fetch.md#extraction-worker):
// the failed load is the worker's error, whatever the host's `--unhandled-rejections` mode.
await import("unpdf");

port.on("message", (request: WorkerRequest) => {
  readPages(request.bytes, request.pageLimit, (page) => {
    port.postMessage({ type: "page", ...page });
  }).then(
    (total) => port.postMessage({ type: "done", total }),
    (error: unknown) => port.postMessage({ type: "error", message: errorMessage(error) }),
  );
});
port.postMessage({ type: "ready" });
