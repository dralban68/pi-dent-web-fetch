/**
 * The tool's errors. `kind` decides whether a stale copy may stand in
 * (specs/web-fetch.md#stale-copy): only a `fetch` failure is served stale; `input` and `cancelled` never are.
 */

export type ErrorKind = "input" | "fetch" | "cancelled";

/** What an attempt's failure states (specs/web-fetch.md#retries, specs/web-fetch.md#details). */
export interface FailureFields {
  /** The code of the network or resolution error (specs/web-fetch.md#responses). */
  readonly code?: string | null;
  /** The final status that failed the attempt (specs/web-fetch.md#responses). */
  readonly httpStatus?: number | null;
  /** The delay of a valid `Retry-After` of the failed response, in seconds. */
  readonly retryAfter?: number | null;
  /** Whether specs/web-fetch.md#retries makes a retry after it. */
  readonly retryable?: boolean;
}

export class WebFetchError extends Error {
  readonly kind: ErrorKind;
  readonly code: string | null;
  readonly httpStatus: number | null;
  readonly retryAfter: number | null;
  readonly retryable: boolean;
  constructor(kind: ErrorKind, message: string, fields: FailureFields = {}) {
    super(message);
    this.name = "WebFetchError";
    this.kind = kind;
    this.code = fields.code ?? null;
    this.httpStatus = fields.httpStatus ?? null;
    this.retryAfter = fields.retryAfter ?? null;
    this.retryable = fields.retryable ?? false;
  }
}

/** The stages of specs/web-fetch.md#timeout-and-cap, in their order. */
export const STAGES = [
  "cache",
  "resolve",
  "request",
  "body",
  "retry",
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
  constructor(stage: Stage, seconds: number, url: string, fields: FailureFields = {}) {
    super("fetch", `WebFetch: timed out in ${stage} after ${seconds.toFixed(1)} s: ${url}`, fields);
    this.name = "WebFetchTimeoutError";
    this.stage = stage;
  }
}

/**
 * `error` with `fields` and its message followed by ` (<parts>)` when there is a part
 * (specs/web-fetch.md#retries): a timeout keeps its stage.
 */
export function withParts(
  error: WebFetchError,
  parts: readonly string[],
  fields: FailureFields,
): WebFetchError {
  const all: FailureFields = {
    code: error.code,
    httpStatus: error.httpStatus,
    retryAfter: error.retryAfter,
    retryable: error.retryable,
    ...fields,
  };
  const next =
    error instanceof WebFetchTimeoutError
      ? new WebFetchTimeoutError(error.stage, 0, "", all)
      : new WebFetchError(error.kind, "", all);
  next.message = parts.length === 0 ? error.message : `${error.message} (${parts.join("; ")})`;
  return next;
}

/** The tool error of a call ended by the caller's abort signal (specs/web-fetch.md#timeout-and-cap). */
export function cancelledError(): WebFetchError {
  return new WebFetchError("cancelled", "WebFetch: cancelled");
}

export function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * The reason and code of a network or resolution error (specs/web-fetch.md#responses): of the
 * error and those reached through `cause`, the first with a string `code` gives `<code>: <message>`;
 * else the message of the last one.
 */
export function errorReason(error: unknown): { reason: string; code: string | null } {
  const seen = new Set<unknown>();
  let current: unknown = error;
  let last: unknown = error;
  while (current !== undefined && current !== null && !seen.has(current)) {
    seen.add(current);
    last = current;
    if (typeof current !== "object") break;
    const code: unknown = Reflect.get(current, "code");
    if (typeof code === "string") {
      return { reason: `${code}: ${errorMessage(current)}`, code };
    }
    current = Reflect.get(current, "cause");
  }
  return { reason: errorMessage(last), code: null };
}
