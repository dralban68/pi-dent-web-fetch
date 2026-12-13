/**
 * The reformat job module (specs/web-fetch.md#reformat-task, specs/web-fetch.md#reformat-progress):
 * `run(input, controller)` reformats one entry's extraction with one model, saving each chunk, and
 * settles with its result text. It uses nothing of the extension's main thread but its input and
 * its controller, and imports at run time only Node's built-in modules and files of the package
 * (specs/web-fetch.md#package), so pi-dent can load it in a job worker.
 */

import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { threadId } from "node:worker_threads";

import {
  CacheWriteError,
  KEPT_REASONS,
  pathsOfEntry,
  readChunkFile,
  readEntry,
  sha256,
  writeChunkFile,
  writeEntryFiles,
  type ChunkFileResult,
  type Entry,
  type EntryPaths,
  type KeptReason,
  type PartResult,
  type ReformatMeta,
} from "./cache.ts";
import { errorMessage } from "./errors.ts";
import { EntryLockError, heldReason, parseHolder, withEntryLock, withHolds } from "./lock.ts";
import {
  chunkBudget,
  chunks as splitChunks,
  completeChunk,
  type Chunk,
  type ChunkModel,
  type JobController,
  type Outcome,
} from "./reformat.ts";
import { stepTimer } from "./timer.ts";

export type {
  Complete,
  Completion,
  CompletionOptions,
  CompletionRequest,
  JobController,
  ProgressUpdate,
} from "./reformat.ts";

/** The durations a task gets through its job input, each an integer of ms, at least 1 (specs/web-fetch.md#reformat-task). */
export interface JobLimits {
  readonly chunk: number;
  readonly heartbeat: number;
  readonly stop: number;
  readonly orphan: number;
  readonly lockRefresh: number;
  readonly lockLease: number;
}

/** The job input (specs/web-fetch.md#reformat-task): a JSON object. */
export interface JobInput {
  readonly jobId: string;
  /** The entry key: the absolute path of the entry directory. */
  readonly entry: string;
  readonly canonicalUrl: string;
  /** The reformat model string. */
  readonly model: string;
  readonly provider: string;
  readonly id: string;
  readonly maxTokens: number;
  readonly reasoning: string | null;
  /** The task's budget in ms. */
  readonly budget: number;
  readonly sourceSha256: string;
  readonly pid: number;
  readonly limits: JobLimits;
}

/** The value `run` returns, which settles the task. */
export interface JobOutcome {
  readonly status: "completed" | "failed" | "cancelled";
  readonly result: string;
}

/** The cause text of a task stopped for a newer extraction (specs/web-fetch.md#reuse, case 3). */
export const REPLACED_CAUSE = "the extraction was replaced by a newer fetch";

/** Results a retry sends again (specs/web-fetch.md#reuse). */
const RETRIED: readonly PartResult[] = ["model error", "timed out"];

/** Whether an entry's `reformat` is reused (specs/web-fetch.md#reuse, case 1). */
export function reuses(
  reformat: ReformatMeta | null,
  modelString: string,
  sourceSha256: string,
): boolean {
  return (
    reformat !== null &&
    reformat.model === modelString &&
    reformat.sourceSha256 === sourceSha256 &&
    reformat.state === "done" &&
    !reformat.parts.some((part) => RETRIED.includes(part.result))
  );
}

/** The `Reformat:` state of `done` (specs/web-fetch.md#result-text). */
export function doneState(meta: ReformatMeta): string {
  const head = `${meta.model}: ${meta.reformatted} of ${meta.chunks} chunks reformatted`;
  const kept = KEPT_REASONS.flatMap((reason) => {
    const count = meta.kept[reason];
    return count === undefined ? [] : [`${reason} ${count}`];
  });
  const total = KEPT_REASONS.reduce((sum, reason) => sum + (meta.kept[reason] ?? 0), 0);
  return kept.length === 0 ? head : `${head}; ${total} kept: ${kept.join(", ")}`;
}

/** The first line of the text of a task whose last write failed starts the line after it. */
export const LAST_WRITE_FAILED = "Cannot record the interrupted state in ";

/**
 * Runs one task (specs/web-fetch.md#reformat-task) to its settlement. Every hold of the entry's
 * lock it takes ends at the latest when it returns (specs/web-fetch.md#entry-lock); it never throws.
 */
export async function run(input: JobInput, controller: JobController): Promise<JobOutcome> {
  const ended = new AbortController();
  const lockLines: string[] = [];
  try {
    return await withHolds(
      {
        settled: ended.signal,
        identity: { pid: input.pid, thread: threadId },
        limits: { lockRefresh: input.limits.lockRefresh, lockLease: input.limits.lockLease },
        job: input.jobId,
        notice: (line) => lockLines.push(line),
      },
      () => new ReformatJob(input, controller, lockLines).run(),
    );
  } catch (error) {
    return {
      status: "failed",
      result: `Reformat of ${input.canonicalUrl} failed: ${failureReason(error)}.`,
    };
  } finally {
    ended.abort();
  }
}

/** Thrown by a write that finds the entry replaced (specs/web-fetch.md#reformat-task). */
class EntryReplaced extends Error {}

type StopReason =
  | { readonly kind: "complete" }
  | { readonly kind: "nothing"; readonly meta: ReformatMeta }
  | { readonly kind: "other"; readonly model: string }
  | { readonly kind: "replaced" }
  | { readonly kind: "budget" }
  | { readonly kind: "abort"; readonly message: string }
  | { readonly kind: "failed"; readonly error: unknown };

/** Reasons whose task makes a last write, counted from the stop bound (specs/web-fetch.md#reformat-task). */
const BOUNDED: readonly StopReason["kind"][] = ["budget", "abort", "failed"];

function abortMessage(signal: AbortSignal): string {
  const reason: unknown = signal.reason;
  return reason instanceof Error ? reason.message : String(reason);
}

/** The `<reason>` of a failure (specs/web-fetch.md#reformat-progress). */
function failureReason(error: unknown): string {
  return errorMessage(error).replace(/^WebFetch: /, "");
}

/** Whether a `running` state of another process is at most `orphanMs` old (specs/web-fetch.md#reformat-task). */
function runsElsewhere(
  reformat: ReformatMeta | null,
  pid: number,
  orphanMs: number,
): reformat is ReformatMeta {
  if (reformat === null || reformat.state !== "running" || reformat.pid === pid) return false;
  const updated = reformat.updatedAt === null ? Number.NaN : Date.parse(reformat.updatedAt);
  return Date.now() - updated <= orphanMs;
}

class ReformatJob {
  private readonly input: JobInput;
  private readonly controller: JobController;
  private readonly paths: EntryPaths;
  private readonly model: ChunkModel;
  /** Fires when the task ends: its completions stop, and its holds' waits end. */
  private readonly stop = new AbortController();
  /** Fires at the stop bound: the last write's wait and the write itself end. */
  private readonly bound = new AbortController();
  private boundTimer: ReturnType<typeof setTimeout> | undefined;
  private readonly startedAt = new Date().toISOString();
  private progressAt = this.startedAt;
  private chunks: Chunk[] = [];
  private chunkShas: string[] = [];
  private parts: PartResult[] = [];
  /** Each reformatted chunk's text, as its chunk file holds it. */
  private texts: (string | undefined)[] = [];
  private unreadable = 0;
  /** Whether the first write is done: only then is there a state to record. */
  private wrote = false;
  /** Whether the last write holds the entry's lock. */
  private holding = false;
  /** Whether step 3 wrote `done`. */
  private assembled = false;
  /** The step 3 last started, settled either way. */
  private assembling: Promise<void> = Promise.resolve();
  private writes: Promise<void> = Promise.resolve();
  private reason: StopReason | undefined;
  private finished: () => void = () => {};
  /** The lines of the `.lock` removals that failed (specs/web-fetch.md#reformat-progress). */
  private readonly lockLines: readonly string[];

  constructor(input: JobInput, controller: JobController, lockLines: readonly string[]) {
    this.input = input;
    this.controller = controller;
    this.paths = pathsOfEntry(input.entry);
    this.model = {
      provider: input.provider,
      id: input.id,
      maxTokens: input.maxTokens,
      reasoning: input.reasoning,
    };
    this.lockLines = lockLines;
  }

  async run(): Promise<JobOutcome> {
    const done = new Promise<void>((settle) => {
      this.finished = settle;
    });
    const cancelBudget = stepTimer(this.input.budget, () => this.end({ kind: "budget" }));
    // The cause text of a stop for a newer extraction means the entry was replaced (specs/web-fetch.md#reformat-task).
    const { signal } = this.controller;
    const onAbort = (): void => {
      const message = abortMessage(signal);
      this.end(message === REPLACED_CAUSE ? { kind: "replaced" } : { kind: "abort", message });
    };
    if (signal.aborted) onAbort();
    else signal.addEventListener("abort", onAbort, { once: true });
    const heartbeat = setInterval(
      () => this.enqueue(() => this.writeMeta()),
      this.input.limits.heartbeat,
    );
    try {
      this.enqueue(() => this.begin());
      await done;
      await this.untilBound(this.writes);
      return await this.settle();
    } finally {
      cancelBudget();
      clearInterval(heartbeat);
      clearTimeout(this.boundTimer);
      signal.removeEventListener("abort", onAbort);
    }
  }

  /** Ends the task with the first reason given; its completions stop, and its stop bound starts. */
  private end(reason: StopReason): void {
    if (this.reason !== undefined) return;
    this.reason = reason;
    if (BOUNDED.includes(reason.kind)) {
      this.boundTimer = setTimeout(() => this.bound.abort(), this.input.limits.stop);
    }
    this.stop.abort();
    this.finished();
  }

  /** Resolves when `work` settles or the stop bound passes, whichever comes first. */
  private untilBound(work: Promise<void>): Promise<void> {
    const signal = this.bound.signal;
    if (signal.aborted) return Promise.resolve();
    return new Promise<void>((settle) => {
      const onBound = (): void => settle();
      signal.addEventListener("abort", onBound, { once: true });
      void work.finally(() => {
        signal.removeEventListener("abort", onBound);
        settle();
      });
    });
  }

  /** Runs `write` after every earlier one, unless the task has ended. */
  private enqueue(write: () => Promise<void>): void {
    this.writes = this.writes.then(async () => {
      if (this.reason !== undefined) return;
      try {
        await write();
      } catch (error) {
        this.end(error instanceof EntryReplaced ? { kind: "replaced" } : { kind: "failed", error });
      }
    });
  }

  /**
   * Runs `work` in a hold of the entry's lock (specs/web-fetch.md#entry-lock), whose wait ends when
   * `signal` fires. Each hold of the task starts with a read of the entry: it takes no lock when
   * the entry directory does not exist, the read then finding the entry replaced, and a write in
   * it failing its check. A failed or lost hold fails as a write with its reason.
   */
  private async hold<T>(work: () => Promise<T>, signal: AbortSignal): Promise<T> {
    try {
      return await withEntryLock(this.paths.dir, work, { signal, read: true });
    } catch (error) {
      if (!(error instanceof EntryLockError)) throw error;
      throw new CacheWriteError(error.dir, error.reason, { renamed: false, cut: false });
    }
  }

  /**
   * The start (specs/web-fetch.md#reformat-task): in one hold, the start check, then the chunks
   * split, their files read, and the first write.
   */
  private async begin(): Promise<void> {
    const { sourceSha256, pid, model } = this.input;
    const proceed = await this.hold(async () => {
      const entry = await readEntry(this.paths);
      if (typeof entry === "string" || entry.meta.extractedSha256 !== sourceSha256) {
        throw new EntryReplaced();
      }
      const reformat = entry.meta.reformat;
      if (reuses(reformat, model, sourceSha256) && reformat !== null) {
        this.end({ kind: "nothing", meta: reformat });
        return false;
      }
      if (runsElsewhere(reformat, pid, this.input.limits.orphan)) {
        this.end({ kind: "other", model: reformat.model });
        return false;
      }
      this.chunks = splitChunks(entry.extracted, chunkBudget(this.input.maxTokens));
      this.chunkShas = this.chunks.map((chunk) => sha256(chunk.text));
      this.texts = Array.from({ length: this.chunks.length });
      this.parts = await Promise.all(this.chunks.map((chunk, index) => this.initial(chunk, index)));
      await this.write(entry, "running");
      this.wrote = true;
      return true;
    }, this.stop.signal);
    if (!proceed) return;
    this.report();
    if (!this.parts.includes("pending")) {
      this.enqueue(() => this.assemble());
      return;
    }
    for (const [index, part] of this.parts.entries()) {
      if (part === "pending") void this.complete(index);
    }
  }

  /** A chunk's part at the start: `too long`, its valid chunk file's result, or `pending`. */
  private async initial(chunk: Chunk, index: number): Promise<PartResult> {
    if (chunk.tooLong) return "too long";
    const file = await readChunkFile(this.paths, index);
    if (file === "unreadable") this.unreadable += 1;
    if (typeof file === "string") return "pending";
    if (
      file.model !== this.input.model ||
      file.sourceSha256 !== this.input.sourceSha256 ||
      file.chunkSha256 !== this.chunkShas[index]
    ) {
      return "pending";
    }
    if (file.result === "reformatted") {
      if (file.text === null) return "pending";
      this.texts[index] = file.text;
    }
    return file.result;
  }

  /** One chunk's completion through the controller; its settlement is queued as a write. */
  private async complete(index: number): Promise<void> {
    const outcome = await completeChunk(
      this.controller.complete,
      this.model,
      this.chunks[index]?.text ?? "",
      this.stop.signal,
      this.input.limits.chunk,
    );
    if (outcome === "stopped") return;
    this.enqueue(() => this.settleChunk(index, outcome));
  }

  /** Step 1 of specs/web-fetch.md#reformat-task: the chunk file, then `meta.json`, then progress. */
  private async settleChunk(index: number, outcome: Outcome): Promise<void> {
    const result: PartResult = "text" in outcome ? "reformatted" : outcome.reason;
    await this.hold(async () => {
      const entry = await this.readOwn();
      if (result !== "timed out" && result !== "model error" && result !== "too long") {
        const fileResult: ChunkFileResult = result;
        await writeChunkFile(this.paths, index, {
          model: this.input.model,
          sourceSha256: this.input.sourceSha256,
          chunkSha256: this.chunkShas[index] ?? "",
          result: fileResult,
          text: "text" in outcome ? outcome.text : null,
        });
      }
      this.parts[index] = result;
      if ("text" in outcome) this.texts[index] = outcome.text;
      this.progressAt = new Date().toISOString();
      await this.write(entry, "running");
    }, this.stop.signal);
    this.report(`chunk ${index + 1} of ${this.chunks.length}: ${result}`);
    if (!this.parts.includes("pending")) this.enqueue(() => this.assemble());
  }

  /** Step 3, its wait for the lock ending when `signal` fires. */
  private assemble(signal: AbortSignal = this.stop.signal): Promise<void> {
    const step = this.assembleOnce(signal);
    this.assembling = step.then(
      () => {},
      () => {},
    );
    return step;
  }

  /** Step 3: `extracted.md`, `content.md` and `meta.json` with `done`. */
  private async assembleOnce(signal: AbortSignal): Promise<void> {
    await this.hold(async () => {
      const entry = await this.readOwn();
      const texts = this.chunks.map((chunk, index) => this.texts[index] ?? chunk.text);
      const joined = texts.join("\n\n");
      const content = joined === "" ? "" : `${joined}\n`;
      const finishedAt = new Date().toISOString();
      const meta = this.reformatMeta("done", finishedAt, null);
      const report = this.text(this.finishedLine(meta));
      await writeEntryFiles(this.location(), this.paths, {
        extracted: entry.extracted,
        content,
        meta: {
          ...entry.meta,
          contentModel: content === entry.extracted ? null : this.input.model,
          reformat: { ...meta, report },
        },
      });
      this.assembled = true;
    }, signal);
    this.end({ kind: "complete" });
  }

  /**
   * Step 3 for a task that ended with no chunk pending (specs/web-fetch.md#reformat-task): the one
   * in flight, else a new one, by the stop bound. The reason the task then ends with.
   */
  private async lastAssembly(reason: StopReason): Promise<StopReason> {
    try {
      await this.bounded(async () => {
        await this.assembling;
        if (!this.assembled) await this.assemble(this.bound.signal);
      });
      return { kind: "complete" };
    } catch (error) {
      if (this.assembled) return { kind: "complete" };
      if (error instanceof EntryReplaced) return { kind: "replaced" };
      return reason.kind === "failed" ? reason : { kind: "failed", error };
    }
  }

  /** The cache directory holding the entry: a write of the task creates no `.gitignore` in it. */
  private location(): { readonly dir: string; readonly owned: boolean } {
    return { dir: dirname(dirname(this.paths.dir)), owned: false };
  }

  /** The entry, when its `reformat` is still this task's; else it was replaced. */
  private async readOwn(): Promise<Entry> {
    const entry = await readEntry(this.paths);
    const reformat = typeof entry === "string" ? null : entry.meta.reformat;
    if (
      typeof entry === "string" ||
      reformat === null ||
      reformat.model !== this.input.model ||
      reformat.sourceSha256 !== this.input.sourceSha256 ||
      reformat.startedAt !== this.startedAt
    ) {
      throw new EntryReplaced();
    }
    return entry;
  }

  /** Step 2, the heartbeat: `meta.json` with a new `updatedAt`, its wait ending with the task. */
  private async writeMeta(): Promise<void> {
    await this.hold(async () => {
      const entry = await this.readOwn();
      await this.write(entry, "running");
    }, this.stop.signal);
  }

  /**
   * The last write: `meta.json` with `interrupted` and `report`, ended at the stop bound, its waits
   * for the thread's turn and for the lock included (specs/web-fetch.md#reformat-task).
   */
  private async lastWrite(report: string): Promise<void> {
    await this.bounded(() =>
      this.hold(async () => {
        this.holding = true;
        const entry = await this.readOwn();
        await this.write(entry, "interrupted", report);
      }, this.bound.signal),
    );
  }

  /** Runs `work`, which fails with `boundError` once the stop bound passes; past it, never starts. */
  private async bounded(work: () => Promise<void>): Promise<void> {
    const bound = this.bound.signal;
    if (bound.aborted) throw this.boundError();
    const running = work();
    const result = await new Promise<{ error: unknown } | undefined>((settle) => {
      const onBound = (): void => settle({ error: this.boundError() });
      if (bound.aborted) onBound();
      else bound.addEventListener("abort", onBound, { once: true });
      running.then(
        () => {
          bound.removeEventListener("abort", onBound);
          settle(undefined);
        },
        (error: unknown) => {
          bound.removeEventListener("abort", onBound);
          settle({ error });
        },
      );
    });
    if (result !== undefined) throw result.error;
  }

  /**
   * The failure of a last write the stop bound ended: the lock's holder, unless the last write or
   * another hold of this task holds the lock.
   */
  private boundError(): CacheWriteError {
    const lockPath = join(this.paths.dir, ".lock");
    let reason = `the stop bound of ${this.input.limits.stop} ms passed`;
    if (!this.holding) {
      let bytes: Buffer | undefined;
      try {
        bytes = readFileSync(lockPath);
      } catch {
        // The holder is unknown: the reason names the lock only.
        bytes = undefined;
      }
      const own = bytes !== undefined && parseHolder(bytes)?.job === this.input.jobId;
      if (!own) reason = heldReason(lockPath, bytes);
    }
    return new CacheWriteError(this.paths.dir, reason, { renamed: false, cut: false });
  }

  private async write(
    entry: Entry,
    state: "running" | "interrupted",
    report?: string,
  ): Promise<void> {
    const finishedAt = state === "running" ? null : new Date().toISOString();
    await writeEntryFiles(this.location(), this.paths, {
      extracted: entry.extracted,
      content: entry.content,
      meta: {
        ...entry.meta,
        contentModel: entry.meta.contentModel ?? null,
        reformat: this.reformatMeta(state, finishedAt, report ?? null),
      },
    });
  }

  private reformatMeta(
    state: ReformatMeta["state"],
    finishedAt: string | null,
    report: string | null,
  ): ReformatMeta {
    const kept: Partial<Record<KeptReason, number>> = {};
    for (const reason of KEPT_REASONS) {
      const count = this.parts.filter((part) => part === reason).length;
      if (count > 0) kept[reason] = count;
    }
    return {
      model: this.input.model,
      sourceSha256: this.input.sourceSha256,
      state,
      pid: this.input.pid,
      startedAt: this.startedAt,
      progressAt: this.progressAt,
      updatedAt: new Date().toISOString(),
      finishedAt,
      report,
      chunks: this.chunks.length,
      pending: this.parts.filter((part) => part === "pending").length,
      reformatted: this.parts.filter((part) => part === "reformatted").length,
      kept,
      parts: this.parts.map((result, index) => ({
        result,
        length:
          result === "reformatted"
            ? (this.texts[index] ?? "").length
            : (this.chunks[index]?.text.length ?? 0),
      })),
    };
  }

  /** `progress` with the counts and, after the first call, the line (specs/web-fetch.md#reformat-progress). */
  private report(line?: string): void {
    const meta = this.reformatMeta("running", null, null);
    const counts: Record<string, number> = {
      total: meta.chunks,
      reformatted: meta.reformatted,
      pending: meta.pending,
      ...meta.kept,
    };
    this.controller.progress(line === undefined ? { counts } : { line, counts });
  }

  private finishedLine(meta: ReformatMeta): string {
    return `Reformat of ${this.input.canonicalUrl} finished: ${doneState(meta)}. Read ${this.paths.content}.`;
  }

  /** The result text: the first line, the line of unreadable chunk files, `extra`, then the lock lines. */
  private text(first: string, extra: readonly string[] = []): string {
    const lines = [first];
    if (this.unreadable > 0) {
      lines.push(`Unreadable reformat chunk files ignored: ${this.unreadable}.`);
    }
    return [...lines, ...extra, ...this.lockLines].join("\n");
  }

  private stand(): string {
    const pending = this.parts.filter((part) => part === "pending").length;
    return `${this.chunks.length - pending} of ${this.chunks.length} chunks settled, ${pending} pending`;
  }

  /** The settlement, after the last write of its case (specs/web-fetch.md#reformat-task). */
  private async settle(): Promise<JobOutcome> {
    let reason: StopReason = this.reason ?? { kind: "failed", error: new Error("the task ended") };
    // "No chunk is pending" is the first case of the end, whatever ended the task.
    if (BOUNDED.includes(reason.kind) && this.wrote && !this.parts.includes("pending")) {
      reason = await this.lastAssembly(reason);
    }
    const url = this.input.canonicalUrl;
    const again = `Call WebFetch with action "reformat" again to continue.`;
    switch (reason.kind) {
      case "complete":
        return {
          status: "completed",
          result: this.text(this.finishedLine(this.reformatMeta("done", null, null))),
        };
      case "nothing":
        return { status: "completed", result: this.text(this.finishedLine(reason.meta)) };
      case "other":
        return {
          status: "cancelled",
          result: this.text(
            `Reformat of ${url} not started: a task of ${reason.model} is running in another process.`,
          ),
        };
      case "replaced":
        return {
          status: "cancelled",
          result: this.text(`Reformat of ${url} stopped: the entry was replaced by a newer fetch.`),
        };
      default:
        break;
    }
    let status: JobOutcome["status"];
    let first: string;
    if (reason.kind === "budget") {
      status = "completed";
      first = `Reformat of ${url} stopped at its time limit of ${this.input.budget / 1000} s: ${this.stand()}. ${again}`;
    } else if (reason.kind === "abort") {
      status = "cancelled";
      first = `Reformat of ${url} cancelled (${reason.message}): ${this.stand()}. ${again}`;
    } else {
      status = "failed";
      first = `Reformat of ${url} failed: ${failureReason(reason.error)}. ${this.stand()}.`;
    }
    // A task that made no first write has no state to record.
    if (!this.wrote) return { status, result: this.text(first) };
    // The result text is built again after the last write, so a `.lock` it could not remove has its line.
    try {
      await this.lastWrite(this.text(first));
      return { status, result: this.text(first) };
    } catch (error) {
      if (error instanceof EntryReplaced) return { status, result: this.text(first) };
      const line = `${LAST_WRITE_FAILED}${this.paths.meta}: ${failureReason(error)}.`;
      return { status, result: this.text(first, [line]) };
    }
  }
}
