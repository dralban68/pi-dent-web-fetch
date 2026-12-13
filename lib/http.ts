/**
 * The request: address guard, redirects, timeout, cancellation and size cap
 * (specs/web-fetch.md#request-headers, specs/web-fetch.md#address-guard,
 * specs/web-fetch.md#redirects, specs/web-fetch.md#timeout-and-cap, specs/web-fetch.md#responses),
 * and what decides a retry (specs/web-fetch.md#retries).
 * Uses `node:http` and `node:https` so that each connection goes to the
 * address the guard checked.
 */

import { lookup as dnsLookup } from "node:dns/promises";
import { request as httpRequest, type IncomingHttpHeaders, type IncomingMessage } from "node:http";
import { request as httpsRequest } from "node:https";
import { isIP, type LookupFunction } from "node:net";
import { PassThrough, Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import { createBrotliDecompress, createGunzip, createInflate } from "node:zlib";

import { blockedKind, canonicalIp, isLocalhostName, resolveAddresses } from "./address.ts";
import { isTextMediaType, mediaType } from "./decode.ts";
import { WebFetchError, WebFetchTimeoutError, errorReason, type TimeoutStage } from "./errors.ts";
import { stepTimer } from "./timer.ts";

export const MAX_REDIRECTS = 5;
/** specs/web-fetch.md#timeout-and-cap: `fetch` and `idle`, in ms, unless `FetchRequest.limits` replaces them. */
export const FETCH_LIMITS = { fetch: 20_000, idle: 10_000 } as const;
/** The cap of specs/web-fetch.md#timeout-and-cap for the text kinds of specs/web-fetch.md#content-types. */
export const MAX_BODY_BYTES = 10 * 1024 * 1024;
/** The cap of specs/web-fetch.md#timeout-and-cap for stored files, PDFs included (5.8). */
export const MAX_STORED_BYTES = 50 * 1024 * 1024;
export const ACCEPT = "text/markdown, text/html;q=0.9, text/plain;q=0.8, application/pdf;q=0.7";

/** specs/web-fetch.md#retries: the most attempts of a call, and `backoff` in ms. */
export const MAX_ATTEMPTS = 3;
export const BACKOFF_MS = 500;
/** The final statuses that make a retry (specs/web-fetch.md#responses, specs/web-fetch.md#retries). */
const RETRY_STATUSES = new Set([429, 502, 503, 504]);
/** The network and resolution error codes that make a retry (specs/web-fetch.md#retries). */
const RETRY_CODES = new Set(["ECONNRESET", "ECONNREFUSED", "ETIMEDOUT", "EAI_AGAIN", "EPIPE"]);

const IMF_FIXDATE =
  /^(?:Mon|Tue|Wed|Thu|Fri|Sat|Sun), (\d{2}) (Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec) (\d{4}) (\d{2}):(\d{2}):(\d{2}) GMT$/;
const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

/**
 * The delay of a valid `Retry-After` in whole seconds (specs/web-fetch.md#retries): digits only, a safe integer, or
 * an IMF-fixdate minus `now`, at least 0, rounded up; null for any other value.
 */
export function retryAfterSeconds(value: string | null, now: number): number | null {
  if (value === null) return null;
  const text = value.trim();
  if (/^\d+$/.test(text)) {
    const seconds = Number(text);
    return Number.isSafeInteger(seconds) ? seconds : null;
  }
  const match = IMF_FIXDATE.exec(text);
  if (match === null) return null;
  const [, day, month, year, hour, minute, second] = match;
  const parts = [year, day, hour, minute, second].map(Number);
  const [y = 0, d = 0, h = 0, m = 0, s = 0] = parts;
  const monthIndex = MONTHS.indexOf(month ?? "");
  const at = Date.UTC(y, monthIndex, d, h, m, s);
  const date = new Date(at);
  // A date the calendar does not hold (31 Feb, hour 24) is not valid.
  if (date.getUTCDate() !== d || date.getUTCHours() !== h || date.getUTCMinutes() !== m) {
    return null;
  }
  if (date.getUTCSeconds() !== s || date.getUTCMonth() !== monthIndex) return null;
  return Math.ceil(Math.max(0, at - now) / 1000);
}

/** The backoff before retry `n` (1 or 2), in ms (specs/web-fetch.md#retries). */
export function backoffMs(n: number, backoff: number, random: number = Math.random()): number {
  return backoff * 3 ** (n - 1) * (1 + random / 2);
}

/** Every address of a host name (the test seam of specs/web-fetch.md#test-seam). */
export type Resolver = (hostname: string) => Promise<string[]>;

export const systemResolver: Resolver = async (hostname) =>
  (await dnsLookup(hostname, { all: true, verbatim: true })).map((entry) => entry.address);

export interface Validators {
  readonly etag: string | null;
  readonly lastModified: string | null;
}

/** Durations in ms (specs/web-fetch.md#timeout-and-cap); each defaults to `FETCH_LIMITS`. */
export interface FetchLimits {
  /** The budget of the `resolve`, `request` and `body` stages of all hops, from the call's start. */
  readonly fetch?: number;
  /** The bound of one `resolve`, one `request`, and the `body` between network bytes. */
  readonly idle?: number;
}

export interface FetchRequest {
  readonly url: string;
  readonly userAgent: string;
  readonly validators?: Validators | undefined;
  /** The `Accept` value (specs/web-fetch.md#request-headers); `ACCEPT` when absent. */
  readonly accept?: string | undefined;
  readonly signal?: AbortSignal | undefined;
  readonly resolve: Resolver;
  readonly allowedAddresses: ReadonlySet<string>;
  readonly limits?: FetchLimits | undefined;
  readonly maxBytes?: number;
  /** Called as each stage starts; the function it returns, as the stage ends (the tool's progress and timings). */
  readonly onStage?: ((stage: TimeoutStage) => () => void) | undefined;
  /** `stall` of specs/web-fetch.md#test-seam: this stage's work never ends and ignores its signal. */
  readonly stall?: TimeoutStage | undefined;
}

export interface FetchResponse {
  readonly status: number;
  readonly finalUrl: string;
  readonly contentType: string | null;
  readonly etag: string | null;
  readonly lastModified: string | null;
  /** The body after content decoding; empty for a 304. */
  readonly body: Buffer;
}

const REDIRECTS = new Set([301, 302, 303, 307, 308]);

/** What every stage of one call shares: its start, its URL, the caller's signal and the fetch budget. */
interface CallClock {
  readonly start: number;
  readonly url: string;
  readonly caller: AbortSignal | undefined;
  readonly fetch: AbortSignal;
  readonly onStage: ((stage: TimeoutStage) => () => void) | undefined;
  readonly stall: TimeoutStage | undefined;
}

function header(headers: IncomingHttpHeaders, name: string): string | null {
  const value = headers[name];
  if (Array.isArray(value)) return value.join(", ");
  return value ?? null;
}

/**
 * Runs one stage (specs/web-fetch.md#timeout-and-cap): it ends at the idle bound (re-armed by
 * `touch`), at the fetch budget, or on the caller's abort, whichever first. The work gets a signal
 * that fires then; a work that ignores it is left behind, the stage rejects regardless.
 */
function runStage<T>(
  stage: TimeoutStage,
  clock: CallClock,
  idleMs: number,
  work: (signal: AbortSignal, touch: () => void) => Promise<T>,
): Promise<T> {
  return new Promise<T>((done, fail) => {
    const ctl = new AbortController();
    let idle: ReturnType<typeof setTimeout> | undefined;
    let finished = false;
    const ended = clock.onStage?.(stage);
    const touch = (): void => {
      if (finished) return;
      clearTimeout(idle);
      idle = setTimeout(() => ctl.abort(), idleMs);
    };
    const outer = (): void => ctl.abort();
    const finish = (): void => {
      if (!finished) ended?.();
      finished = true;
      clearTimeout(idle);
      clock.fetch.removeEventListener("abort", outer);
      clock.caller?.removeEventListener("abort", outer);
    };
    ctl.signal.addEventListener(
      "abort",
      () => {
        finish();
        if (clock.caller?.aborted === true) {
          fail(new WebFetchError("cancelled", "WebFetch: cancelled"));
          return;
        }
        const seconds = (performance.now() - clock.start) / 1000;
        fail(new WebFetchTimeoutError(stage, seconds, clock.url));
      },
      { once: true },
    );
    clock.fetch.addEventListener("abort", outer, { once: true });
    clock.caller?.addEventListener("abort", outer, { once: true });
    touch();
    if (clock.fetch.aborted || clock.caller?.aborted === true) {
      ctl.abort();
      return;
    }
    const pending: Promise<T> =
      clock.stall === stage ? new Promise<T>(() => {}) : work(ctl.signal, touch);
    pending.then(
      (value) => {
        finish();
        done(value);
      },
      (error: unknown) => {
        finish();
        fail(error);
      },
    );
  });
}

/** The checked address to connect to, or the guard's refusal (specs/web-fetch.md#address-guard). */
async function guardedAddress(
  url: URL,
  request: FetchRequest,
  clock: CallClock,
  idleMs: number,
): Promise<string> {
  const host = url.hostname.replace(/^\[|\]$/g, "");
  if (isIP(host) === 0 && isLocalhostName(host)) {
    throw new WebFetchError("fetch", `WebFetch: refused ${url.href}: ${host} is a loopback name`);
  }
  let addresses: string[];
  if (isIP(host) === 0) {
    try {
      addresses = await runStage("resolve", clock, idleMs, (signal) =>
        resolveAddresses(request.resolve, host, signal),
      );
    } catch (error) {
      if (error instanceof WebFetchError) throw error;
      const { reason, code } = errorReason(error);
      throw new WebFetchError("fetch", `WebFetch: cannot resolve ${host}: ${reason}`, {
        code,
        retryable: code !== null && RETRY_CODES.has(code),
      });
    }
    if (addresses.length === 0) {
      throw new WebFetchError("fetch", `WebFetch: cannot resolve ${host}: no addresses`);
    }
  } else {
    addresses = [host];
  }
  for (const address of addresses) {
    if (request.allowedAddresses.has(canonicalIp(address))) continue;
    const kind = blockedKind(address);
    if (kind !== undefined) {
      throw new WebFetchError(
        "fetch",
        `WebFetch: refused ${url.href}: ${host} is a ${kind} address (${address})`,
      );
    }
  }
  const first = addresses[0];
  if (first === undefined) throw new WebFetchError("fetch", `WebFetch: cannot resolve ${host}`);
  return first;
}

function pinnedLookup(address: string): LookupFunction {
  const family = isIP(address);
  return (_hostname, options, callback) => {
    if (options.all) callback(null, [{ address, family }]);
    else callback(null, address, family);
  };
}

function send(url: URL, address: string, headers: Record<string, string>, signal: AbortSignal) {
  const host = url.hostname.replace(/^\[|\]$/g, "");
  const options = {
    host,
    port: url.port === "" ? undefined : Number(url.port),
    path: `${url.pathname}${url.search}`,
    method: "GET",
    headers,
    signal,
    agent: false,
    lookup: pinnedLookup(address),
    ...(isIP(host) === 0 ? { servername: host } : {}),
  };
  return new Promise<IncomingMessage>((resolve, reject) => {
    const req =
      url.protocol === "https:" ? httpsRequest(options, resolve) : httpRequest(options, resolve);
    req.on("error", reject);
    req.end();
  });
}

/** The decoder of the body's Content-Encoding; a pass-through when there is none. */
function decoder(response: IncomingMessage): Transform {
  const encoding = (header(response.headers, "content-encoding") ?? "").trim().toLowerCase();
  if (encoding === "" || encoding === "identity") return new PassThrough();
  if (encoding === "gzip" || encoding === "x-gzip") return createGunzip();
  if (encoding === "deflate") return createInflate();
  if (encoding === "br") return createBrotliDecompress();
  response.destroy();
  throw new Error(`unknown Content-Encoding ${encoding}`);
}

/**
 * Reads the body of the `body` stage (specs/web-fetch.md#timeout-and-cap). `pipeline` destroys every
 * stream on a failure, the decoder included; `signal` destroys the response.
 */
async function readBody(
  response: IncomingMessage,
  maxBytes: number,
  finalUrl: string,
  signal: AbortSignal,
  touch: () => void,
): Promise<Buffer> {
  const decode = decoder(response);
  const tap = new Transform({
    transform(chunk: Buffer, _encoding, callback) {
      touch();
      callback(null, chunk);
    },
  });
  const chunks: Buffer[] = [];
  let size = 0;
  const onAbort = (): void => {
    response.destroy();
  };
  if (signal.aborted) onAbort();
  else signal.addEventListener("abort", onAbort, { once: true });
  try {
    await pipeline(response, tap, decode, async (source: AsyncIterable<Buffer>) => {
      for await (const chunk of source) {
        size += chunk.length;
        if (size > maxBytes) {
          throw new WebFetchError(
            "fetch",
            `WebFetch: response from ${finalUrl} exceeds ${maxBytes} bytes; nothing was cached`,
          );
        }
        chunks.push(chunk);
      }
    });
  } finally {
    signal.removeEventListener("abort", onAbort);
  }
  return Buffer.concat(chunks);
}

/**
 * Fetches `request.url` per specs/web-fetch.md#request-headers, specs/web-fetch.md#address-guard,
 * specs/web-fetch.md#redirects, specs/web-fetch.md#timeout-and-cap, specs/web-fetch.md#responses.
 * The `resolve`, `request` and `body` stages end at their idle bound and at the fetch budget, and on
 * `request.signal`; a timeout rejects with a `WebFetchTimeoutError` naming the stage.
 */
export async function fetchPage(request: FetchRequest): Promise<FetchResponse> {
  const fetchMs = request.limits?.fetch ?? FETCH_LIMITS.fetch;
  const idleMs = request.limits?.idle ?? FETCH_LIMITS.idle;
  const budget = new AbortController();
  const cancelBudget = stepTimer(fetchMs, () => budget.abort());
  const clock: CallClock = {
    start: performance.now(),
    url: request.url,
    caller: request.signal,
    fetch: budget.signal,
    onStage: request.onStage,
    stall: request.stall,
  };
  const headers: Record<string, string> = {
    "user-agent": request.userAgent,
    accept: request.accept ?? ACCEPT,
    "accept-encoding": "gzip, deflate, br",
  };
  if (request.validators?.etag != null) headers["if-none-match"] = request.validators.etag;
  if (request.validators?.lastModified != null) {
    headers["if-modified-since"] = request.validators.lastModified;
  }

  let hop = request.url;
  // specs/web-fetch.md#retries: a `body` stage that passes its bound before the first byte makes a retry.
  let received = false;
  try {
    let url = new URL(request.url);
    for (let redirects = 0; ; redirects += 1) {
      hop = url.href;
      const address = await guardedAddress(url, request, clock, idleMs);
      const response = await runStage("request", clock, idleMs, (signal) =>
        send(url, address, headers, signal),
      );
      const status = response.statusCode ?? 0;
      if (REDIRECTS.has(status)) {
        response.resume();
        if (redirects >= MAX_REDIRECTS) {
          throw new WebFetchError(
            "fetch",
            `WebFetch: more than ${MAX_REDIRECTS} redirects from ${request.url}`,
          );
        }
        const location = header(response.headers, "location");
        let target: URL;
        try {
          if (location === null) throw new Error("no Location");
          target = new URL(location, hop);
        } catch {
          throw new WebFetchError("fetch", `WebFetch: redirect from ${hop} has no valid Location`);
        }
        if (target.protocol !== "http:" && target.protocol !== "https:") {
          throw new WebFetchError(
            "fetch",
            `WebFetch: redirect to ${target.href} refused: only http and https`,
          );
        }
        url = target;
        continue;
      }
      const hasValidator =
        headers["if-none-match"] !== undefined || headers["if-modified-since"] !== undefined;
      const ok = (status >= 200 && status <= 299) || (status === 304 && hasValidator);
      if (!ok) {
        // specs/web-fetch.md#retries: a failed response's body is discarded and its connection closed.
        response.destroy();
        throw new WebFetchError("fetch", `WebFetch: HTTP ${status} from ${hop}`, {
          httpStatus: status,
          retryAfter: retryAfterSeconds(header(response.headers, "retry-after"), Date.now()),
          retryable: RETRY_STATUSES.has(status),
        });
      }
      if (status === 304) {
        response.resume();
        return {
          status,
          finalUrl: hop,
          contentType: header(response.headers, "content-type"),
          etag: header(response.headers, "etag"),
          lastModified: header(response.headers, "last-modified"),
          body: Buffer.alloc(0),
        };
      }
      const maxBytes =
        request.maxBytes ??
        (isTextMediaType(mediaType(header(response.headers, "content-type")) ?? "")
          ? MAX_BODY_BYTES
          : MAX_STORED_BYTES);
      const body = await runStage("body", clock, idleMs, (signal, touch) =>
        readBody(response, maxBytes, hop, signal, () => {
          received = true;
          touch();
        }),
      );
      return {
        status,
        finalUrl: hop,
        contentType: header(response.headers, "content-type"),
        etag: header(response.headers, "etag"),
        lastModified: header(response.headers, "last-modified"),
        body,
      };
    }
  } catch (error) {
    if (error instanceof WebFetchTimeoutError) {
      // specs/web-fetch.md#retries: the bound of `request`, or of `body` before its first byte.
      const retryable = error.stage === "request" || (error.stage === "body" && !received);
      if (!retryable) throw error;
      throw new WebFetchTimeoutError(
        error.stage,
        (performance.now() - clock.start) / 1000,
        clock.url,
        {
          retryable,
        },
      );
    }
    if (error instanceof WebFetchError) throw error;
    const { reason, code } = errorReason(error);
    throw new WebFetchError("fetch", `WebFetch: fetching ${hop} failed: ${reason}`, {
      code,
      retryable: code !== null && RETRY_CODES.has(code),
    });
  } finally {
    cancelBudget();
  }
}
