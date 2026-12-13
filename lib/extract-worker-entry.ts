/**
 * The extraction worker's entry (specs/web-fetch.md#extraction-worker): decodes a body and runs
 * either the extraction or, for a worker stopped at its bound, its fallback, for each request the
 * host posts; it posts back its result or the reason it threw. Loaded through jiti by
 * `extract-worker.mjs`, the worker thread `extract-worker.ts` starts; the host stops the thread at
 * its bound.
 */

import { parentPort } from "node:worker_threads";

import { decodeBody, type ContentKind } from "./decode.ts";
import { errorMessage } from "./errors.ts";
import { fallbackText, type FallbackKind } from "./fallback.ts";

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

function bufferOf(bytes: Uint8Array): Buffer {
  return Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
}

/** The body's text and the notice of specs/web-fetch.md#character-decoding, when there is one. */
function decode(bytes: Uint8Array, contentType: string | null, kind: ContentKind) {
  const result = decodeBody(bufferOf(bytes), contentType, kind);
  return { text: result.text, notices: result.notice === undefined ? [] : [result.notice] };
}

port.on("message", (request: WorkerRequest) => {
  void work(request).catch((error: unknown) => {
    port.postMessage({ type: "error", message: errorMessage(error) });
  });
});

async function work(request: WorkerRequest): Promise<void> {
  if (request.type === "fallback") {
    const body = decode(request.body, request.contentType, request.kind);
    port.postMessage({
      type: "fallback",
      text: fallbackText(request.kind, body.text),
      notices: body.notices,
    });
    return;
  }
  // The extraction's modules are loaded only for an extraction, so a fallback worker starts at once.
  const { extract } = await import("./extract.ts");
  const body = decode(request.body, request.contentType, request.kind);
  const extracted = extract(request.kind, body.text, request.finalUrl);
  port.postMessage({
    type: "done",
    extracted: { ...extracted, notices: [...body.notices, ...extracted.notices] },
  });
}
