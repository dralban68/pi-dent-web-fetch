/**
 * The tool's errors. `kind` decides whether a stale copy may stand in
 * (specs/web-fetch.md#stale-copy): only a `fetch` failure is served stale; `input` and `cancelled` never are.
 */

export type ErrorKind = "input" | "fetch" | "cancelled";

export class WebFetchError extends Error {
  readonly kind: ErrorKind;
  constructor(kind: ErrorKind, message: string) {
    super(message);
    this.name = "WebFetchError";
    this.kind = kind;
  }
}

/** The stages of specs/web-fetch.md#timeout-and-cap, in their order. */
export const STAGES = [
  "cache",
  "resolve",
  "request",
  "body",
  "extract",
  "write",
  "reformat",
] as const;
export type Stage = (typeof STAGES)[number];

/** The stages of specs/web-fetch.md#timeout-and-cap that the request layer bounds. */
export type TimeoutStage = "resolve" | "request" | "body";

/** A stage that passed its bound (specs/web-fetch.md#timeout-and-cap); a `fetch` failure. */
export class WebFetchTimeoutError extends WebFetchError {
  readonly stage: Stage;
  constructor(stage: Stage, seconds: number, url: string) {
    super("fetch", `WebFetch: timed out in ${stage} after ${seconds.toFixed(1)} s: ${url}`);
    this.name = "WebFetchTimeoutError";
    this.stage = stage;
  }
}

/** The tool error of a call ended by the caller's abort signal (specs/web-fetch.md#timeout-and-cap). */
export function cancelledError(): WebFetchError {
  return new WebFetchError("cancelled", "WebFetch: cancelled");
}

export function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
