/**
 * The `WebFetch` tool (specs/web-fetch.md): registration (specs/web-fetch.md#tool), the call's flow over the
 * cache (specs/web-fetch.md#cache), its deadline and stages (specs/web-fetch.md#timeout-and-cap), the reformat
 * (specs/web-fetch.md#reformat) and the result (specs/web-fetch.md#result).
 */

import { readFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { threadId } from "node:worker_threads";

import type { AgentToolResult, ToolDefinition } from "@earendil-works/pi-coding-agent";
import { Text } from "@earendil-works/pi-tui";
import { Type } from "typebox";

import {
  CacheWriteError,
  NOTICE_UNREADABLE,
  entryPaths,
  filePath,
  readEntry,
  sha256,
  writeEntryFiles,
  type Entry,
  type EntryPaths,
  type EntryWrite,
  type Meta,
  type ReformatMeta,
  type WriteOutcome,
} from "./cache.ts";
import type { Environment, WebConfig } from "./config.ts";
import { contentKind, decodeBody, fileExtension, type ContentKind } from "./decode.ts";
import {
  STAGES,
  WebFetchError,
  WebFetchTimeoutError,
  cancelledError,
  errorMessage,
  type Stage,
  type TimeoutStage,
} from "./errors.ts";
import { extract } from "./extract.ts";
import {
  extractInWorker,
  fallbackInWorker,
  noticeInThread,
  type WorkerEntry,
} from "./extract-worker.ts";
import { timeoutNotice, type FallbackKind } from "./fallback.ts";
import { fetchPage, systemResolver, type FetchResponse, type Resolver } from "./http.ts";
import { chooseLocation, relativeUnder, type CacheLocation } from "./location.ts";
import { TaskApiError, type EventBus } from "./extension-task.ts";
import {
  NOTICE_NO_TEXT,
  NOTICE_PAGE_LIMIT,
  NOTICE_TIMEOUT,
  EXTRACTION_BUDGET_MS,
  extractPdf,
  noticeFailed,
  noticeInThread as pdfNoticeInThread,
  pagesToMarkdown,
} from "./pdf.ts";
import type { Registry } from "./reformat.ts";
import {
  TASK_LIMITS,
  createReformatInstance,
  entryKey,
  entryState,
  isOrphaned,
  reformatStage,
  taskRunsFor,
  type ReformatInstance,
  type StageInput,
  type StageOutcome,
  type TaskDetails,
  type TaskLimits,
} from "./reformat-task.ts";
import { canonicalIp } from "./address.ts";
import { stepTimer } from "./timer.ts";
import { withHolds, type LockIdentity } from "./lock.ts";
import { canonicalUrl, validateUrl } from "./url.ts";

export const PREVIEW_CHARS = 4000;
export const DEFAULT_MAX_AGE_HOURS = 24;
/** The default of the `timeout` parameter, in seconds (`deadline` of specs/web-fetch.md#timeout-and-cap). */
export const DEFAULT_TIMEOUT_SECONDS = 300;
/** The default of the `timeout` parameter for `reformat`: the task's budget (`budget` of specs/web-fetch.md#reformat-task). */
export const DEFAULT_BUDGET_SECONDS = TASK_LIMITS.budget / 1000;
/** `idle` and the most `reserve` may be (specs/web-fetch.md#timeout-and-cap), in ms. */
export const STAGE_LIMITS = { idle: 10_000, reserve: 2_000 } as const;
/** How long a stage whose signal fired waits for its work to stop before it settles regardless. */
const WATCHDOG_GRACE_MS = 500;

export const WebFetchSchema = Type.Object({
  url: Type.String({ description: "The http or https page to fetch" }),
  refresh: Type.Optional(
    Type.Boolean({ description: "Fetch unconditionally, even when the cached copy is fresh" }),
  ),
  maxAgeHours: Type.Optional(
    Type.Number({ minimum: 0, description: "Freshness limit in hours; default 24" }),
  ),
  action: Type.Optional(
    Type.Enum(["fetch", "reformat"], {
      description:
        "fetch (default), or reformat: fetch, then start, resume or join a background task in which the reformat model fixes the Markdown",
    }),
  ),
  // specs/web-fetch.md#registration: removed parameters reach `execute` with any value, to be refused there.
  reformat: Type.Optional(Type.Unknown({ description: 'Removed; pass action: "reformat"' })),
  wait: Type.Optional(Type.Unknown({ description: "Removed; follow the task with the Task tool" })),
  cache: Type.Optional(
    Type.String({
      description:
        'Where to cache: "project" (.pi/web-cache/ in the working directory), "session" (the session\'s temporary folder), or a folder path; omit it for the configured default',
    }),
  ),
  timeout: Type.Optional(
    Type.Number({
      exclusiveMinimum: 0,
      description: `Seconds the call may take, default ${DEFAULT_TIMEOUT_SECONDS}; for action reformat, the task's time budget, default ${DEFAULT_BUDGET_SECONDS}`,
    }),
  ),
});

export const WEBFETCH_DESCRIPTION =
  "Fetch a web page (http or https) as Markdown and cache it, by default under .pi/web-cache/ in the working directory. A non-text response (image, archive, PDF, anything without a text content type) is stored unchanged into the cache entry as file.<ext>; PDFs also get their text extracted. Returns the cache path of content.md, the status (fetched, cached, revalidated, stale) and a preview; read the rest of the page from the path. Text hidden from readers is removed. A fresh cached copy is served without network access.";

export type FetchStatus = "fetched" | "cached" | "revalidated" | "stale";

export interface StoredFileDetails {
  readonly path: string;
  readonly absolutePath: string;
  readonly contentType: string;
  readonly bytes: number;
}

export interface WebFetchDetails {
  readonly status: FetchStatus;
  readonly path: string;
  readonly extractedPath: string;
  readonly absolutePath: string;
  readonly cacheDir: string;
  readonly url: string;
  readonly canonicalUrl: string;
  readonly finalUrl: string;
  readonly title: string | null;
  readonly fetchedAt: string;
  readonly length: number;
  readonly previewLength: number;
  readonly reformat: ReformatMeta | null;
  /** The display path of `meta.json`. */
  readonly metaPath: string;
  readonly contentModel: string | null;
  /** The task the call started or joined (specs/web-fetch.md#details). */
  readonly task: { readonly taskId: string | null; readonly joined: boolean } | null;
  /** Whether the extraction is the fallback (specs/web-fetch.md#details, specs/web-fetch.md#entry-layout). */
  readonly plainText: boolean;
  readonly file: StoredFileDetails | null;
  /** Milliseconds per name of the `Timings:` line (specs/web-fetch.md#details). */
  readonly timings: Readonly<Record<string, number>>;
  readonly notices: readonly string[];
}

/** The `details` of a progress update (specs/web-fetch.md#progress). */
export interface WebFetchProgress {
  readonly stage: Stage;
  readonly elapsedMs: number;
}

export type ProgressUpdate = (update: AgentToolResult<WebFetchProgress>) => void;

/** The durations of specs/web-fetch.md#test-seam's `limits`, in ms. */
export interface WebFetchLimits extends TaskLimits {
  /** Replaces the default of the `timeout` parameter. */
  readonly deadline?: number;
  readonly idle?: number;
  readonly reserve?: number;
}

/** The test seam of specs/web-fetch.md#test-seam. */
export interface WebFetchOptions {
  readonly resolve?: Resolver;
  readonly allowedAddresses?: readonly string[];
  /** specs/web-fetch.md#cache-location: the environment, read at each call; the home and temporary folders. */
  readonly env?: Environment;
  readonly homeDir?: string;
  readonly tmpDir?: string;
  readonly limits?: WebFetchLimits;
  /** The stage whose work never ends and ignores its signal. */
  readonly stall?: Stage;
  /** The host's event bus, for pi-dent's extension task API (specs/web-fetch.md#reuse). */
  readonly events?: EventBus;
  /** The entry each kind of worker starts from (specs/web-fetch.md#extraction-worker). */
  readonly workers?: { readonly extract?: WorkerEntry; readonly pdf?: WorkerEntry };
  /** The process and thread ids of the entry lock's holder records and of `reformat.pid` (specs/web-fetch.md#entry-lock). */
  readonly identity?: LockIdentity;
}

export interface CallContext {
  readonly cwd: string;
  readonly modelRegistry: Registry;
  readonly sessionManager?: { getSessionId(): string };
  /** Reports a warning of specs/web-fetch.md#cache-location to the UI, when there is one. */
  readonly warn?: (message: string) => void;
  /** The update callback of specs/web-fetch.md#progress, when there is one. */
  readonly onUpdate?: ProgressUpdate | undefined;
  readonly toolCallId?: string | undefined;
  /** Sends a warning to the UI, when there is one (specs/web-fetch.md#reformat-progress). */
  readonly notify?: ((message: string) => void) | undefined;
  /** The extension instance's reformat state; a shared default when absent. */
  readonly reformatInstance?: ReformatInstance | undefined;
}

export interface WebFetchParams {
  readonly url: string;
  readonly refresh?: boolean | undefined;
  readonly maxAgeHours?: number | undefined;
  readonly action?: string | undefined;
  /** Removed (specs/web-fetch.md#registration): refused with any value. */
  readonly reformat?: unknown;
  /** Removed (specs/web-fetch.md#registration): refused with any value. */
  readonly wait?: unknown;
  readonly cache?: string | undefined;
  readonly timeout?: number | undefined;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function userAgent(): string {
  const pkg: unknown = JSON.parse(
    readFileSync(new URL("../package.json", import.meta.url), "utf8"),
  );
  const version = isRecord(pkg) && typeof pkg.version === "string" ? pkg.version : "0.0.0";
  const homepage = isRecord(pkg) && typeof pkg.homepage === "string" ? pkg.homepage : "";
  return `pi-dent-web-fetch/${version} (+${homepage})`;
}

const USER_AGENT = userAgent();

/**
 * One call's deadline, stages, progress and timings (specs/web-fetch.md#timeout-and-cap,
 * specs/web-fetch.md#progress, specs/web-fetch.md#result-text).
 */
class CallClock {
  readonly start: number;
  readonly url: string;
  readonly stall: Stage | undefined;
  readonly deadlineMs: number;
  readonly idleMs: number;
  readonly reserveMs: number;
  /** Fires at the deadline or on the caller's abort signal. */
  readonly signal: AbortSignal;
  private readonly caller: AbortSignal | undefined;
  private readonly deadline = new AbortController();
  private readonly cancelDeadline: () => void;
  private readonly timings = new Map<Stage, number>();
  private readonly onUpdate: ProgressUpdate | undefined;
  private current: Stage = "cache";

  constructor(call: {
    start: number;
    url: string;
    caller: AbortSignal | undefined;
    deadlineMs: number;
    limits: WebFetchLimits;
    onUpdate: ProgressUpdate | undefined;
    stall: Stage | undefined;
  }) {
    const { caller, deadlineMs, limits } = call;
    this.start = call.start;
    this.url = call.url;
    this.stall = call.stall;
    this.onUpdate = call.onUpdate;
    this.caller = caller;
    this.deadlineMs = deadlineMs;
    this.idleMs = limits.idle ?? STAGE_LIMITS.idle;
    // `reserve` is 2 s, or a tenth of the timeout when that is less; a seam `limits.reserve` applies
    // as given (specs/web-fetch.md#test-seam).
    this.reserveMs = limits.reserve ?? Math.min(STAGE_LIMITS.reserve, deadlineMs / 10);
    this.cancelDeadline = stepTimer(deadlineMs, () => this.deadline.abort());
    this.signal =
      caller === undefined ? this.deadline.signal : AbortSignal.any([caller, this.deadline.signal]);
  }

  elapsed(): number {
    return performance.now() - this.start;
  }

  /** Milliseconds left until `reserve` before the deadline: the extraction worker's bound. */
  untilReserve(): number {
    return this.deadlineMs - this.reserveMs - this.elapsed();
  }

  dispose(): void {
    this.cancelDeadline();
  }

  /** Starts a stage: the progress update, and its time until the returned function is called. */
  begin(stage: Stage): () => void {
    this.current = stage;
    const at = performance.now();
    this.onUpdate?.({
      content: [{ type: "text", text: `WebFetch: ${stage}` }],
      details: { stage, elapsedMs: Math.floor(at - this.start) },
    });
    let ended = false;
    return () => {
      if (ended) return;
      ended = true;
      this.timings.set(stage, (this.timings.get(stage) ?? 0) + performance.now() - at);
    };
  }

  /** The error of a stage whose signal fired now: cancelled on the caller's abort, else a timeout. */
  failure(stage: Stage): WebFetchError {
    if (this.caller?.aborted === true) return cancelledError();
    return new WebFetchTimeoutError(stage, this.elapsed() / 1000, this.url);
  }

  /**
   * Runs a stage: its work gets one signal, which fires on the caller's abort, at the deadline when
   * `bounded`, and `idle` after the start when `idle`. Once it fires, the stage fails with
   * `failure(stage)`; the watchdog settles it `WATCHDOG_GRACE_MS` later should the work not stop.
   */
  async run<T>(
    stage: Stage,
    bounds: { readonly deadline: boolean; readonly idle?: boolean },
    work: (signal: AbortSignal) => Promise<T>,
  ): Promise<T> {
    const end = this.begin(stage);
    const sources: AbortSignal[] = [bounds.deadline ? this.signal : this.caller].filter(
      (source): source is AbortSignal => source !== undefined,
    );
    const idle = new AbortController();
    const cancelIdle =
      bounds.idle === true ? stepTimer(this.idleMs, () => idle.abort()) : undefined;
    sources.push(idle.signal);
    const signal = AbortSignal.any(sources);
    try {
      // specs/web-fetch.md#test-seam: for `extract`, the stalled work is the extraction in its
      // worker, not the fallback, so `extractStage` emulates the stall itself.
      const pending =
        this.stall === stage && stage !== "extract"
          ? new Promise<T>(() => {})
          : Promise.resolve().then(() => work(signal));
      return await this.watch(signal, pending, () => this.failure(stage));
    } finally {
      cancelIdle?.();
      end();
    }
  }

  /** The `resolve`, `request` and `body` stages of the fetch, bounded by `idle` and the deadline. */
  async fetch(
    url: string,
    options: WebFetchOptions,
    validators: Meta | undefined,
  ): Promise<FetchResponse> {
    const stall: TimeoutStage | undefined =
      this.stall === "resolve" || this.stall === "request" || this.stall === "body"
        ? this.stall
        : undefined;
    const pending = fetchPage({
      url,
      userAgent: USER_AGENT,
      validators,
      signal: this.signal,
      resolve: options.resolve ?? systemResolver,
      allowedAddresses: new Set((options.allowedAddresses ?? []).map(canonicalIp)),
      // The fetch over all hops has no budget of its own: it ends at the deadline.
      limits: { fetch: this.deadlineMs - this.elapsed(), idle: this.idleMs },
      onStage: (stage) => this.begin(stage),
      stall,
    });
    try {
      return await this.watch(this.signal, pending, () => this.failure(this.current));
    } catch (error) {
      // The request layer times its errors from its own start; the call's are from `execute`.
      if (error instanceof WebFetchTimeoutError) {
        throw new WebFetchTimeoutError(error.stage, this.elapsed() / 1000, this.url);
      }
      throw error;
    }
  }

  /** `pending`, or the error `failure` gives when `signal` fires: at once if the work then ends, else after the grace. */
  private watch<T>(signal: AbortSignal, pending: Promise<T>, failure: () => Error): Promise<T> {
    return new Promise<T>((done, fail) => {
      let fired: Error | undefined;
      let grace: ReturnType<typeof setTimeout> | undefined;
      const onFire = (): void => {
        fired = failure();
        const error = fired;
        grace = setTimeout(() => fail(error), WATCHDOG_GRACE_MS);
      };
      const stop = (): void => {
        clearTimeout(grace);
        signal.removeEventListener("abort", onFire);
      };
      if (signal.aborted) onFire();
      else signal.addEventListener("abort", onFire, { once: true });
      pending.then(
        (value) => {
          stop();
          if (fired === undefined) done(value);
          else fail(fired);
        },
        (error: unknown) => {
          stop();
          fail(fired ?? error);
        },
      );
    });
  }

  /** `Timings:` and `details.timings` (specs/web-fetch.md#result-text, specs/web-fetch.md#details). */
  report(): Record<string, number> {
    const timings: Record<string, number> = {};
    for (const stage of STAGES) {
      const ms = this.timings.get(stage);
      if (ms !== undefined) timings[stage] = Math.round(ms);
    }
    timings.total = Math.round(this.elapsed());
    return timings;
  }
}

/** specs/web-fetch.md#result-text: the preview, not splitting a surrogate pair. */
function preview(content: string): string {
  if (content.length <= PREVIEW_CHARS) return content;
  const code = content.charCodeAt(PREVIEW_CHARS - 1);
  const end = code >= 0xd800 && code <= 0xdbff ? PREVIEW_CHARS - 1 : PREVIEW_CHARS;
  return content.slice(0, end);
}

/** specs/web-fetch.md#result-text: the `Reformat:` state of a call that started or joined `task`. */
function taskState(task: TaskDetails, metaPath: string): string {
  if (task.taskId === null) {
    return `${task.model}: running in this process without a task row; its state is in ${metaPath}`;
  }
  return `${task.model}: task ${task.taskId} ${task.joined ? "joined" : "started"}`;
}

function resultText(
  details: WebFetchDetails,
  state: string,
  underCwd: boolean,
  content: string,
  shown: string,
): string {
  const file = details.file;
  const lines = [
    `WebFetch: ${details.status}`,
    ...(underCwd ? [`Path: ${details.path}`] : []),
    `Absolute path: ${details.absolutePath}`,
    ...(file === null
      ? []
      : [
          `File: ${file.path} (${file.bytes} bytes)`,
          `Absolute file: ${file.absolutePath}`,
          `File type: ${file.contentType}`,
        ]),
    ...(details.extractedPath === details.path ? [] : [`Extracted: ${details.extractedPath}`]),
    `Title: ${details.title ?? "(none)"}`,
    `URL: ${details.finalUrl}`,
    `Fetched at: ${details.fetchedAt}`,
    `Length: ${content.length} characters`,
    ...(details.plainText
      ? ["Extraction: fallback (the full extraction timed out; refresh to retry)"]
      : []),
    `Reformat: ${state}`,
    `Timings: ${Object.entries(details.timings)
      .map(([name, ms]) => `${name} ${ms} ms`)
      .join(", ")}`,
    ...details.notices,
    "",
    shown,
  ];
  const remaining = content.length - shown.length;
  if (remaining > 0)
    lines.push(`[${remaining} more characters; read the rest from ${details.path}]`);
  return lines.join("\n");
}

interface Served {
  readonly entry: Entry;
  readonly status: FetchStatus;
}

/** What the `extract` stage takes from a text response (specs/web-fetch.md#content). */
export interface ExtractInput {
  readonly kind: ContentKind;
  readonly body: Buffer;
  readonly contentType: string | null;
  readonly finalUrl: string;
  /** Whether the call read an entry, which a stopped worker fails instead of serving a fallback. */
  readonly hasEntry: boolean;
  /** specs/web-fetch.md#test-seam: the extraction never ends, while its fallback still runs. */
  readonly stall: boolean;
  /** specs/web-fetch.md#test-seam: the entry the extraction and fallback workers start from. */
  readonly entry?: WorkerEntry | undefined;
}

/**
 * What the `extract` stage gives back (specs/web-fetch.md#extraction-worker): the extraction, the
 * fallback that stands in for a worker stopped at its bound, or the stop that fails the call.
 */
export type ExtractOutput =
  | {
      readonly outcome: "extracted";
      readonly markdown: string;
      readonly title: string | null;
      readonly notices: readonly string[];
    }
  | {
      readonly outcome: "fallback";
      readonly kind: FallbackKind;
      readonly markdown: string;
      readonly notices: readonly string[];
    }
  | { readonly outcome: "stopped" };

/**
 * The work of the `extract` stage for a text response (specs/web-fetch.md#timeout-and-cap,
 * specs/web-fetch.md#content), from character decoding to the extraction. `signal` fires at the
 * deadline and on the caller's abort; `workerMs` is the time left until `reserve` before the
 * deadline, the bound of the extraction worker (specs/web-fetch.md#extraction-worker). Neither
 * decoding nor the extraction runs on this thread: the worker does both, and a new worker of its
 * own runs the fallback under the signal of this stage.
 */
export async function extractStage(
  input: ExtractInput,
  signal: AbortSignal,
  workerMs: number,
): Promise<ExtractOutput> {
  try {
    return await extractedBy(input, signal, workerMs);
  } catch (error) {
    if (error instanceof WebFetchError) throw error;
    // specs/web-fetch.md#extraction-worker: a worker that cannot start, throws or exits on its own
    // fails the call with this tool error, which serves the stale copy of an entry.
    throw new WebFetchError(
      "fetch",
      `WebFetch: extracting ${input.finalUrl} failed: ${errorMessage(error)}`,
    );
  }
}

async function extractedBy(
  input: ExtractInput,
  signal: AbortSignal,
  workerMs: number,
): Promise<ExtractOutput> {
  if (input.kind !== "html" && input.kind !== "markdown" && input.kind !== "plain") {
    // specs/web-fetch.md#extraction-worker: data text needs no worker.
    const notices: string[] = [];
    const decoded = decodeBody(input.body, input.contentType, input.kind);
    if (decoded.notice !== undefined) notices.push(decoded.notice);
    const result = extract(input.kind, decoded.text, input.finalUrl);
    return {
      outcome: "extracted",
      markdown: result.markdown,
      title: result.title,
      notices: [...notices, ...result.notices],
    };
  }
  const kind: FallbackKind = input.kind;
  const extraction = await extractInWorker(
    {
      kind: input.kind,
      body: input.body,
      contentType: input.contentType,
      finalUrl: input.finalUrl,
    },
    // A bound already behind the call stops the worker at once.
    { signal, timeoutMs: Math.max(0, workerMs), stall: input.stall, entry: input.entry },
  );
  if (extraction.outcome === "aborted") throw cancelledError();
  if (extraction.outcome === "done") {
    const { markdown, title, notices } = extraction.extracted;
    return {
      outcome: "extracted",
      markdown,
      title,
      notices: withInThread(extraction.unavailable, notices),
    };
  }
  // The worker was stopped at its bound (specs/web-fetch.md#extraction-worker): the call read an
  // entry, so it fails with the timeout naming `extract` and the entry is left as it stands.
  if (input.hasEntry) return { outcome: "stopped" };
  // With no entry the fallback becomes the extraction, in a new worker under this stage's signal:
  // one not done at the deadline is stopped, and the stage fails naming `extract`.
  const fallback = await fallbackInWorker(
    { kind, body: input.body, contentType: input.contentType },
    { signal, timeoutMs: Number.POSITIVE_INFINITY, entry: input.entry },
  );
  if (fallback.outcome !== "done") throw cancelledError();
  return {
    outcome: "fallback",
    kind,
    markdown: fallback.text,
    notices: withInThread(fallback.unavailable, fallback.notices),
  };
}

/** specs/web-fetch.md#extraction-worker: work run in this thread gets its notice first. */
function withInThread(
  unavailable: string | undefined,
  notices: readonly string[],
): readonly string[] {
  return unavailable === undefined ? notices : [noticeInThread(unavailable), ...notices];
}

/** The `write` stage (specs/web-fetch.md#writing): a write cut by its signal fails with the stage's timeout. */
function writeStage(
  clock: CallClock,
  location: CacheLocation,
  paths: EntryPaths,
  entry: EntryWrite,
): Promise<WriteOutcome> {
  return clock.run("write", { deadline: true }, (signal) =>
    writeEntryFiles(location, paths, entry, signal),
  );
}

async function fetchAndStore(
  params: WebFetchParams,
  canonical: string,
  paths: EntryPaths,
  previous: Entry | undefined,
  location: CacheLocation,
  notices: string[],
  clock: CallClock,
  options: WebFetchOptions,
): Promise<Served> {
  const response = await clock.fetch(
    canonical,
    options,
    params.refresh === true ? undefined : previous?.meta,
  );
  const now = new Date().toISOString();
  if (response.status === 304 && previous !== undefined) {
    const meta: Meta = { ...previous.meta, fetchedAt: now };
    const written = await writeStage(clock, location, paths, {
      extracted: previous.extracted,
      content: previous.content,
      meta,
      fromFetch: true,
    });
    notices.push(...written.notices);
    return {
      entry: { meta: written.meta, extracted: previous.extracted, content: written.content },
      status: "revalidated",
    };
  }
  const kind = contentKind(response.contentType, response.finalUrl);
  if (kind === "pdf" || kind === "binary") {
    // specs/web-fetch.md#stored-files, specs/web-fetch.md#pdf: the body is stored unchanged; a PDF's text is extracted.
    const fileName = `file.${fileExtension(response.contentType, response.finalUrl)}`;
    let markdown = "";
    if (kind === "pdf") {
      markdown = await clock.run("extract", { deadline: true }, (signal) =>
        pdfMarkdown(response.body, notices, signal, clock, options.workers?.pdf),
      );
    }
    const meta: Meta = {
      url: params.url,
      canonicalUrl: canonical,
      finalUrl: response.finalUrl,
      fetchedAt: now,
      status: response.status,
      contentType: response.contentType ?? "",
      etag: response.etag,
      lastModified: response.lastModified,
      title: null,
      bytes: response.body.length,
      fileName,
      fileBytes: response.body.length,
      plainText: false,
      extractedSha256: sha256(markdown),
      contentModel: null,
      reformat: null,
    };
    const stored = await writeStage(clock, location, paths, {
      file: [filePath(paths.dir, fileName), response.body],
      extracted: markdown,
      content: markdown,
      meta,
      fromFetch: true,
    });
    notices.push(...stored.notices);
    return {
      entry: { meta: stored.meta, extracted: markdown, content: stored.content },
      status: "fetched",
    };
  }
  const result = await clock.run("extract", { deadline: true }, (signal) =>
    extractStage(
      {
        kind,
        body: response.body,
        contentType: response.contentType,
        finalUrl: response.finalUrl,
        // specs/web-fetch.md#extraction-worker: a worker stopped at its bound serves the fallback only
        // when the call read no entry; with one it fails the call, which serves the stale copy.
        hasEntry: previous !== undefined,
        stall: clock.stall === "extract",
        entry: options.workers?.extract,
      },
      signal,
      clock.untilReserve(),
    ),
  );
  // specs/web-fetch.md#extraction-worker: the deadline passes while the fallback runs, or while work
  // in this thread, which no timer interrupts, runs past it.
  if (result.outcome === "stopped" || clock.elapsed() >= clock.deadlineMs) {
    throw clock.failure("extract");
  }
  notices.push(...result.notices);
  if (result.outcome === "fallback") {
    notices.push(timeoutNotice(clock.elapsed() / 1000, result.kind));
  }
  const meta: Meta = {
    url: params.url,
    canonicalUrl: canonical,
    finalUrl: response.finalUrl,
    fetchedAt: now,
    status: response.status,
    contentType: response.contentType ?? "",
    etag: response.etag,
    lastModified: response.lastModified,
    title: result.outcome === "fallback" ? null : result.title,
    bytes: response.body.length,
    fileName: null,
    fileBytes: null,
    plainText: result.outcome === "fallback",
    extractedSha256: sha256(result.markdown),
    contentModel: null,
    reformat: null,
  };
  const stored = await writeStage(clock, location, paths, {
    extracted: result.markdown,
    content: result.markdown,
    meta,
    fromFetch: true,
  });
  notices.push(...stored.notices);
  return {
    entry: { meta: stored.meta, extracted: result.markdown, content: stored.content },
    status: "fetched",
  };
}

/** The PDF's text (specs/web-fetch.md#pdf), its worker stopped `reserve` before the deadline at the latest. */
async function pdfMarkdown(
  body: Buffer,
  notices: string[],
  signal: AbortSignal,
  clock: CallClock,
  entry: WorkerEntry | undefined,
): Promise<string> {
  const timeoutMs = Math.min(EXTRACTION_BUDGET_MS - clock.elapsed(), clock.untilReserve());
  const extraction = await extractPdf(body, {
    timeoutMs: Math.max(0, timeoutMs),
    signal,
    entry,
  });
  // specs/web-fetch.md#extraction-worker: the PDF worker was unavailable.
  if (extraction.unavailable !== undefined) notices.push(pdfNoticeInThread(extraction.unavailable));
  if (extraction.outcome === "failed") {
    notices.push(noticeFailed(extraction.reason ?? "the extraction failed"));
  }
  if (extraction.outcome === "timeout") notices.push(NOTICE_TIMEOUT);
  if (extraction.outcome === "page-limit") notices.push(NOTICE_PAGE_LIMIT);
  const markdown = pagesToMarkdown(extraction.pages);
  if (
    (extraction.outcome === "complete" || extraction.outcome === "page-limit") &&
    markdown === ""
  ) {
    notices.push(NOTICE_NO_TEXT);
  }
  return markdown;
}

/** The default reformat state of the process, for calls given none (specs/web-fetch.md#chunks). */
const sharedReformatInstance = createReformatInstance();

/** specs/web-fetch.md#registration: the parameter checks, the removed parameters first. */
function checkParams(params: WebFetchParams): {
  action: "fetch" | "reformat";
  maxAgeHours: number;
} {
  if (Object.hasOwn(params, "reformat")) {
    throw new WebFetchError("input", 'WebFetch: reformat was removed; pass action: "reformat"');
  }
  if (Object.hasOwn(params, "wait")) {
    throw new WebFetchError(
      "input",
      "WebFetch: wait was removed; follow the task with the Task tool",
    );
  }
  const maxAgeHours = params.maxAgeHours ?? DEFAULT_MAX_AGE_HOURS;
  if (!Number.isFinite(maxAgeHours) || maxAgeHours < 0) {
    throw new WebFetchError("input", "WebFetch: maxAgeHours must be a number of 0 or more");
  }
  const action = params.action ?? "fetch";
  if (action !== "fetch" && action !== "reformat") {
    throw new WebFetchError("input", 'WebFetch: action must be "fetch" or "reformat"');
  }
  return { action, maxAgeHours };
}

/**
 * The call's timeout and, for `reformat`, the task's budget, in ms (specs/web-fetch.md#registration,
 * specs/web-fetch.md#timeout-and-cap, specs/web-fetch.md#reformat-task).
 */
function callTimes(
  params: WebFetchParams,
  action: "fetch" | "reformat",
  limits: WebFetchLimits,
): { deadlineMs: number; budgetMs: number } {
  const timeout = params.timeout;
  if (timeout !== undefined && (!Number.isFinite(timeout) || timeout <= 0)) {
    throw new WebFetchError("input", "WebFetch: timeout must be a number above 0");
  }
  const defaultDeadline = limits.deadline ?? DEFAULT_TIMEOUT_SECONDS * 1000;
  const given = timeout === undefined ? undefined : timeout * 1000;
  if (action === "reformat") {
    return { deadlineMs: defaultDeadline, budgetMs: given ?? limits.budget ?? TASK_LIMITS.budget };
  }
  return { deadlineMs: given ?? defaultDeadline, budgetMs: 0 };
}

/** One call of the tool (specs/web-fetch.md#request, specs/web-fetch.md#cache, specs/web-fetch.md#content, specs/web-fetch.md#sanitizer, specs/web-fetch.md#reformat, specs/web-fetch.md#configuration, specs/web-fetch.md#result). */
export async function runWebFetch(
  params: WebFetchParams,
  ctx: CallContext,
  config: WebConfig | (() => WebConfig),
  signal: AbortSignal | undefined,
  options: WebFetchOptions = {},
): Promise<AgentToolResult<WebFetchDetails>> {
  const startedAt = performance.now();
  const { action, maxAgeHours } = checkParams(params);
  const limits = options.limits ?? {};
  const { deadlineMs: deadline, budgetMs } = callTimes(params, action, limits);
  const url = validateUrl(params.url);
  const canonical = canonicalUrl(url);
  const clock = new CallClock({
    start: startedAt,
    url: canonical,
    caller: signal,
    deadlineMs: deadline,
    limits,
    onUpdate: ctx.onUpdate,
    stall: options.stall,
  });
  // specs/web-fetch.md#entry-lock: a hold this call takes ends at the latest when the call settles.
  const settled = new AbortController();
  const lockNotices = new LockNotices(ctx.notify);
  try {
    return await withHolds(
      {
        settled: settled.signal,
        identity: callIdentity(options),
        limits,
        notice: (notice) => lockNotices.add(notice),
      },
      () =>
        runCall(
          params,
          ctx,
          config,
          clock,
          canonical,
          { action, maxAgeHours, budgetMs, lockNotices },
          options,
        ),
    );
  } finally {
    settled.abort();
    clock.dispose();
    // A call that failed has no result to carry its lock notices: they go to `notify`.
    lockNotices.flush();
  }
}

/** The taker's identity of the entry lock (specs/web-fetch.md#test-seam). */
function callIdentity(options: WebFetchOptions): LockIdentity {
  return options.identity ?? { pid: process.pid, thread: threadId };
}

/**
 * The notices of `.lock` removals that failed (specs/web-fetch.md#entry-lock): the call's, until its
 * result is built; after that, a hold ended by the call's settlement reports through `notify`.
 */
class LockNotices {
  private readonly pending: string[] = [];
  private closed = false;
  private readonly notify: ((message: string) => void) | undefined;

  constructor(notify: ((message: string) => void) | undefined) {
    this.notify = notify;
  }

  add(notice: string): void {
    if (this.closed) {
      if (this.notify === undefined) process.emitWarning(notice);
      else this.notify(`pi-dent-web-fetch: ${notice}`);
    } else this.pending.push(notice);
  }

  /** The notices so far; later ones go to `notify`. */
  close(): readonly string[] {
    this.closed = true;
    return this.pending.splice(0);
  }

  /** Sends the notices no result took to `notify`. */
  flush(): void {
    for (const notice of this.close()) this.add(notice);
  }
}

async function runCall(
  params: WebFetchParams,
  ctx: CallContext,
  config: WebConfig | (() => WebConfig),
  clock: CallClock,
  canonical: string,
  call: {
    action: "fetch" | "reformat";
    maxAgeHours: number;
    budgetMs: number;
    lockNotices: LockNotices;
  },
  options: WebFetchOptions,
): Promise<AgentToolResult<WebFetchDetails>> {
  const { maxAgeHours } = call;
  const notices: string[] = [];
  const cached = await clock.run("cache", { deadline: true, idle: true }, async (signal) => {
    const webConfig = typeof config === "function" ? config() : config;
    const location = chooseLocation({
      cwd: ctx.cwd,
      param: params.cache,
      setting: webConfig.cache,
      env: options.env ?? process.env,
      homeDir: options.homeDir ?? homedir(),
      tmpDir: options.tmpDir ?? tmpdir(),
      sessionId: ctx.sessionManager?.getSessionId(),
    });
    for (const warning of location.warnings) ctx.warn?.(warning);
    const paths = entryPaths(ctx.cwd, location.dir, canonical);
    return { webConfig, location, paths, read: await readEntry(paths, signal) };
  });
  const { webConfig, location, paths, read } = cached;
  notices.push(...location.notices);
  if (read === "unreadable") notices.push(NOTICE_UNREADABLE);
  const entry = typeof read === "string" ? undefined : read;

  let served: Served;
  let staleAfterTimeout = false;
  const age = entry === undefined ? Number.NaN : Date.now() - Date.parse(entry.meta.fetchedAt);
  if (entry !== undefined && params.refresh !== true && age < maxAgeHours * 3_600_000) {
    served = { entry, status: "cached" };
  } else {
    try {
      served = await fetchAndStore(
        params,
        canonical,
        paths,
        entry,
        location,
        notices,
        clock,
        options,
      );
    } catch (error) {
      if (entry === undefined || !(error instanceof WebFetchError) || error.kind !== "fetch") {
        throw error;
      }
      // specs/web-fetch.md#stale-copy: a cut write, or one that renamed a file before it failed,
      // leaves the entry it described unreadable, so it serves no stale copy.
      if (error instanceof CacheWriteError && !error.intact) throw error;
      if (error instanceof WebFetchTimeoutError && error.stage === "write") throw error;
      notices.push(
        `Refetch failed (${error.message}); serving the copy fetched at ${entry.meta.fetchedAt}.`,
      );
      served = { entry, status: "stale" };
      staleAfterTimeout = error instanceof WebFetchTimeoutError;
    }
  }

  let final = served.entry;
  let task: TaskDetails | null = null;
  let live: boolean | undefined;
  // specs/web-fetch.md#reformat-model: only `action` `reformat` requests the reformat.
  if (call.action === "reformat") {
    if (staleAfterTimeout) notices.push("Reformat skipped: the fetch timed out.");
    else {
      const started = await reformatStep(clock, {
        entry: final,
        paths,
        location,
        canonical,
        config: webConfig,
        registry: ctx.modelRegistry,
        budgetMs: call.budgetMs,
        limits: options.limits ?? {},
        identity: callIdentity(options),
        events: options.events,
        toolCallId: ctx.toolCallId,
        notify: ctx.notify,
        instance: ctx.reformatInstance ?? sharedReformatInstance,
      });
      final = started.entry;
      task = started.task;
      live = started.live;
      notices.push(...started.notices);
    }
  }
  const meta = final.meta;
  const storedFile =
    meta.fileName == null
      ? null
      : (() => {
          const absolutePath = filePath(paths.dir, meta.fileName);
          return {
            path: relativeUnder(ctx.cwd, absolutePath) ?? absolutePath,
            absolutePath,
            contentType: meta.contentType,
            bytes: meta.fileBytes ?? meta.bytes,
          };
        })();
  const shown = preview(final.content);
  let state: string;
  if (task === null) {
    // specs/web-fetch.md#reuse: a `running` state with no task running for the entry can be orphaned.
    if (live === undefined && meta.reformat?.state === "running") {
      live = taskRuns(paths, options.events, call.action, notices);
    }
    const orphaned = isOrphaned(
      meta.reformat,
      options.limits?.orphan ?? TASK_LIMITS.orphan,
      live === true,
      callIdentity(options).pid,
    );
    state = entryState(meta, orphaned);
    if (meta.reformat !== null && (meta.reformat.state === "interrupted" || orphaned)) {
      notices.push('Reformat was interrupted; call WebFetch with action "reformat" to resume it.');
    }
  } else state = taskState(task, paths.displayMeta);
  notices.push(...call.lockNotices.close());
  const details: WebFetchDetails = {
    status: served.status,
    path: paths.displayContent,
    extractedPath:
      final.extracted === final.content ? paths.displayContent : paths.displayExtracted,
    absolutePath: paths.content,
    cacheDir: location.dir,
    url: params.url,
    canonicalUrl: canonical,
    finalUrl: final.meta.finalUrl,
    title: final.meta.title,
    fetchedAt: final.meta.fetchedAt,
    length: final.content.length,
    previewLength: shown.length,
    reformat: final.meta.reformat,
    metaPath: paths.displayMeta,
    contentModel: final.meta.contentModel ?? null,
    task: task === null ? null : { taskId: task.taskId, joined: task.joined },
    plainText: final.meta.plainText === true,
    file: storedFile,
    timings: clock.report(),
    notices,
  };
  const text = resultText(
    details,
    state,
    paths.relativeContent !== undefined,
    final.content,
    shown,
  );
  return { content: [{ type: "text", text }], details };
}

/**
 * Whether a task runs for the entry (specs/web-fetch.md#reuse): an unexpected `find` answer is the tool
 * error in a call with `action` `reformat`, and a notice reporting no job in one with `fetch`.
 */
function taskRuns(
  paths: EntryPaths,
  events: EventBus | undefined,
  action: "fetch" | "reformat",
  notices: string[],
): boolean {
  try {
    return taskRunsFor(entryKey(paths), events);
  } catch (error) {
    if (action === "reformat" || !(error instanceof TaskApiError)) throw error;
    notices.push(`Cannot ask pi-dent for the reformat task: ${error.reason}.`);
    return false;
  }
}

/**
 * The `reformat` stage (specs/web-fetch.md#timeout-and-cap, specs/web-fetch.md#reformat-model): bounded
 * by the deadline, which, once passed, skips the reformat instead of failing the call. A task the
 * decision started or joined is reported even when the deadline passes after it.
 */
async function reformatStep(
  clock: CallClock,
  input: Omit<StageInput, "signal" | "decided">,
): Promise<StageOutcome> {
  const decision: { outcome?: StageOutcome } = {};
  try {
    return await clock.run("reformat", { deadline: true }, (signal) =>
      reformatStage({
        ...input,
        signal,
        decided: (outcome) => {
          decision.outcome = outcome;
        },
      }),
    );
  } catch (error) {
    if (!(error instanceof WebFetchTimeoutError)) throw error;
    if (decision.outcome !== undefined) return decision.outcome;
    const seconds = /after (\S+) s/.exec(error.message)?.[1] ?? (clock.elapsed() / 1000).toFixed(1);
    return {
      entry: input.entry,
      notices: [`Reformat skipped: timed out in reformat after ${seconds} s.`],
      task: null,
    };
  }
}

function isDetails(value: unknown): value is WebFetchDetails {
  return isRecord(value) && typeof value.status === "string" && typeof value.path === "string";
}

/** The tool, and the abort of its standalone reformat tasks at `session_shutdown` (specs/web-fetch.md#reformat-task). */
export interface WebFetchTool extends ToolDefinition<
  typeof WebFetchSchema,
  WebFetchDetails | WebFetchProgress
> {
  shutdown(): Promise<void>;
}

/** Builds the tool (specs/web-fetch.md#test-seam); `config` returns the configuration read per specs/web-fetch.md#configuration. */
export function createWebFetchTool(
  config: () => WebConfig,
  options: WebFetchOptions = {},
): WebFetchTool {
  // specs/web-fetch.md#cache-location: each distinct warning is reported once per extension instance.
  const warned = new Set<string>();
  const reformatInstance = createReformatInstance();
  return {
    shutdown: () => reformatInstance.shutdown(),
    name: "WebFetch",
    label: "Web Fetch",
    description: WEBFETCH_DESCRIPTION,
    promptSnippet: "Fetch a web page as Markdown, cached in the working folder",
    parameters: WebFetchSchema,
    async execute(toolCallId, params, signal, onUpdate, ctx) {
      const warn = (message: string): void => {
        if (!ctx.hasUI || warned.has(message)) return;
        warned.add(message);
        ctx.ui.notify(`pi-dent-web-fetch: ${message}`, "warning");
      };
      const call: CallContext = {
        cwd: ctx.cwd,
        modelRegistry: ctx.modelRegistry,
        sessionManager: ctx.sessionManager,
        warn,
        onUpdate,
        toolCallId,
        notify: ctx.hasUI ? (message) => ctx.ui.notify(message, "warning") : undefined,
        reformatInstance,
      };
      // specs/web-fetch.md#timeout-and-cap: the configuration is read in the `cache` stage.
      return runWebFetch(params, call, config, signal, options);
    },
    renderCall(args) {
      return new Text(`WebFetch ${args.url}`, 0, 0);
    },
    renderResult(result, renderOptions) {
      const details = result.details;
      if (!renderOptions.isPartial && isDetails(details)) {
        return new Text(`${details.status} ${details.path}`, 0, 0);
      }
      const first = result.content[0];
      return new Text(first !== undefined && first.type === "text" ? first.text : "", 0, 0);
    },
  };
}
