/**
 * The reformat stage and task (specs/web-fetch.md#reformat-model, specs/web-fetch.md#reuse,
 * specs/web-fetch.md#chunks, specs/web-fetch.md#reformat-task, specs/web-fetch.md#reformat-progress):
 * the checks, the choice between reuse, another process and a task in one hold of the entry's lock, and the
 * task that reformats the chunks, saving each, as a pi-dent extension task or standalone.
 */

import { AsyncLocalStorage } from "node:async_hooks";
import { resolve } from "node:path";

import {
  CacheWriteError,
  KEPT_REASONS,
  readChunkFile,
  readEntry,
  sha256,
  writeChunkFile,
  writeEntryFiles,
  type ChunkFileResult,
  type Entry,
  type EntryPaths,
  type KeptReason,
  type Meta,
  type PartResult,
  type ReformatMeta,
} from "./cache.ts";
import type { WebConfig } from "./config.ts";
import { errorMessage } from "./errors.ts";
import {
  findLive,
  probe,
  register,
  type EventBus,
  type TaskProgressUpdate,
  type TaskSettlement,
} from "./extension-task.ts";
import type { CacheLocation } from "./location.ts";
import {
  EntryLockError,
  withEntryLock,
  withHolds,
  type LockIdentity,
  type LockLimits,
} from "./lock.ts";
import { resolveModelString } from "./model.ts";
import {
  chunkBudget,
  chunks as splitChunks,
  completeChunk,
  type Chunk,
  type Outcome,
  type Registry,
  type TaskModel,
  type TaskRegistry,
} from "./reformat.ts";
import { stepTimer } from "./timer.ts";

/** The durations of specs/web-fetch.md#test-seam this module and the entry lock use, in ms. */
export interface TaskLimits extends LockLimits {
  readonly chunk?: number;
  readonly heartbeat?: number;
  readonly budget?: number;
  readonly orphan?: number;
}

/** `chunk`, `heartbeat`, `budget` and `orphan` (specs/web-fetch.md#completion, specs/web-fetch.md#reformat-task, specs/web-fetch.md#reuse). */
export const TASK_LIMITS = {
  chunk: 60_000,
  heartbeat: 30_000,
  budget: 900_000,
  orphan: 90_000,
} as const;

/** Completions that run at once per extension instance (specs/web-fetch.md#chunks). */
export const COMPLETION_PLACES = 4;

/** The reason a standalone task's signal aborts with at `session_shutdown`. */
const SESSION_ENDED = "the session ended";

/**
 * Runs work in the async context of this module's load: a task started inside a call holds none of
 * its holds of the entry's lock and is not bounded by its settlement (specs/web-fetch.md#entry-lock).
 */
const detached = AsyncLocalStorage.snapshot();

/** The completion places of one extension instance, granted by task start, then chunk order (specs/web-fetch.md#chunks). */
export class CompletionPlaces {
  private free: number;
  private readonly waiting: {
    readonly order: number;
    readonly index: number;
    readonly grant: (granted: boolean) => void;
  }[] = [];

  constructor(size = COMPLETION_PLACES) {
    this.free = size;
  }

  /** `true` once a place is held; `false` when `signal` fired first. */
  acquire(order: number, index: number, signal: AbortSignal): Promise<boolean> {
    if (signal.aborted) return Promise.resolve(false);
    if (this.free > 0 && this.waiting.length === 0) {
      this.free -= 1;
      return Promise.resolve(true);
    }
    return new Promise<boolean>((done) => {
      const onAbort = (): void => {
        const at = this.waiting.indexOf(waiter);
        if (at !== -1) this.waiting.splice(at, 1);
        done(false);
      };
      const waiter = {
        order,
        index,
        grant: (granted: boolean): void => {
          signal.removeEventListener("abort", onAbort);
          done(granted);
        },
      };
      const at = this.waiting.findIndex(
        (other) => other.order > order || (other.order === order && other.index > index),
      );
      if (at === -1) this.waiting.push(waiter);
      else this.waiting.splice(at, 0, waiter);
      signal.addEventListener("abort", onAbort, { once: true });
    });
  }

  release(): void {
    const next = this.waiting.shift();
    if (next === undefined) this.free += 1;
    else next.grant(true);
  }
}

/** The reformat state of one extension instance: its completion places and standalone tasks. */
export interface ReformatInstance {
  readonly places: CompletionPlaces;
  /** Orders tasks by their start, for the places. */
  nextOrder(): number;
  /** Starts a standalone task, aborted by `shutdown`. */
  standalone(work: (signal: AbortSignal) => Promise<unknown>): void;
  /** Aborts the standalone tasks (`session_shutdown`) and waits for them to settle. */
  shutdown(): Promise<void>;
  /** Resolves once every standalone task started so far has settled. */
  idle(): Promise<void>;
}

export function createReformatInstance(): ReformatInstance {
  const places = new CompletionPlaces();
  const tasks = new Map<AbortController, Promise<unknown>>();
  let order = 0;
  return {
    places,
    nextOrder: () => {
      order += 1;
      return order;
    },
    standalone(work) {
      const controller = new AbortController();
      const running = work(controller.signal).finally(() => tasks.delete(controller));
      tasks.set(controller, running);
    },
    async shutdown() {
      const running = [...tasks.entries()];
      for (const [controller] of running) controller.abort(new Error(SESSION_ENDED));
      await Promise.allSettled(running.map(([, task]) => task));
    },
    async idle() {
      await Promise.allSettled(tasks.values());
    },
  };
}

/** The abort reason of the record's signal: a later call stopped the task for a newer extraction (specs/web-fetch.md#reuse). */
const PREVIOUS_EXTRACTION = "the extraction was replaced by a newer fetch";

/** The wait between `find` requests while a stopped job leaves pi-dent's job table (specs/web-fetch.md#reuse). */
const JOB_GONE_MS = 20;

/**
 * The process's record of one reformat task (specs/web-fetch.md#reuse): the model string and budget a
 * joining call follows, the extraction it reformats, and how a later call stops it. It is kept from
 * the `register` request or the standalone start until the task ends.
 */
class TaskRecord {
  readonly model: string;
  readonly budgetMs: number;
  readonly sourceSha256: string;
  /** `true` once `run` was called: a job pi-dent cancels while queued before then starts no task. */
  started = false;
  private readonly stopper = new AbortController();
  private settleStopped: () => void = () => {};
  private readonly stopped: Promise<void>;

  constructor(model: string, budgetMs: number, sourceSha256: string) {
    this.model = model;
    this.budgetMs = budgetMs;
    this.sourceSha256 = sourceSha256;
    this.stopped = new Promise<void>((settle) => {
      this.settleStopped = settle;
    });
  }

  /** The signal a task ends by when a later call stops it (specs/web-fetch.md#reuse). */
  get signal(): AbortSignal {
    return this.stopper.signal;
  }

  /** Stops the task as a replaced entry does, settling it `cancelled`; resolves once it has. */
  stop(): Promise<void> {
    if (!this.stopper.signal.aborted) this.stopper.abort(new Error(PREVIOUS_EXTRACTION));
    return this.stopped;
  }

  /** The task ended, or its job left the job table without starting it. */
  end(): void {
    this.settleStopped();
  }
}

/** The running tasks, kept once per process by the entry directory's absolute path (specs/web-fetch.md#writing). */
const RUNNING_KEY = Symbol.for("pi-dent-web-fetch:reformat-tasks");
function processRecord(): Map<string, TaskRecord> {
  const held: unknown = Reflect.get(globalThis, RUNNING_KEY);
  if (held instanceof Map) return held;
  const fresh = new Map<string, TaskRecord>();
  Reflect.set(globalThis, RUNNING_KEY, fresh);
  return fresh;
}
const runningTasks = processRecord();

/** The entry key of specs/web-fetch.md#reuse: the absolute path of the entry directory. */
export function entryKey(paths: EntryPaths): string {
  return resolve(paths.dir);
}

/** Whether a task of this process runs for the entry. */
export function runsInProcess(paths: EntryPaths): boolean {
  return runningTasks.has(entryKey(paths));
}

/**
 * The record of the entry's task a call may join (specs/web-fetch.md#reuse). A job pi-dent cancels
 * while it is queued leaves the job table without calling `run` (pi-dent-agent
 * `specs/extension-task-api.md`, cancellation and stop grace): its record then stands for no task of
 * this process, so it is forgotten instead of joined.
 */
function recordedTask(key: string, bus: EventBus | undefined): TaskRecord | undefined {
  const record = runningTasks.get(key);
  if (record === undefined || record.started) return record;
  if (bus !== undefined && findLive(bus, key)) return record;
  record.end();
  runningTasks.delete(key);
  return undefined;
}

/**
 * Waits until no live job of `key` is left in pi-dent's job table, so a `register` starts a new job
 * instead of joining the doomed one (specs/web-fetch.md#reuse, case 3); at most until `signal` fires.
 * A job pi-dent has not called `run` for yet cannot be waited on through its task, so the job table
 * is asked: `find` reports stopping and queued jobs as live, and leaves them out once they left.
 */
async function untilJobGone(bus: EventBus, key: string, signal: AbortSignal): Promise<void> {
  while (!signal.aborted && findLive(bus, key)) {
    await new Promise((next) => setTimeout(next, JOB_GONE_MS));
  }
}

/**
 * Whether a `running` state is orphaned (specs/web-fetch.md#reuse), `live` telling whether a job or
 * task of the entry lives and `pid` being this process's id: a state of this process's id with no
 * task running for it is orphaned at once.
 */
export function isOrphaned(
  reformat: ReformatMeta | null,
  orphanMs: number,
  live: boolean,
  pid: number,
): boolean {
  if (reformat === null || reformat.state !== "running" || live) return false;
  if (reformat.pid === pid) return true;
  const updated = reformat.updatedAt === null ? Number.NaN : Date.parse(reformat.updatedAt);
  return !(Date.now() - updated <= orphanMs);
}

/** Results a retry sends again (specs/web-fetch.md#reuse). */
const RETRIED: readonly PartResult[] = ["model error", "timed out"];

const STAND = (settled: number, total: number, pending: number): string =>
  `${settled} of ${total} chunks settled, ${pending} pending`;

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

/** The `Reformat:` state of an entry with no task started or joined (specs/web-fetch.md#result-text). */
export function entryState(meta: Meta, orphaned: boolean): string {
  const reformat = meta.reformat;
  if (reformat === null) return "none";
  const settled = reformat.chunks - reformat.pending;
  let state: string;
  if (reformat.state === "running" && !orphaned) {
    state = `${reformat.model}: running, ${settled} of ${reformat.chunks} chunks settled, last progress ${reformat.progressAt ?? "(none)"}`;
  } else if (reformat.state === "done") {
    state = doneState(reformat);
  } else {
    state = `${reformat.model}: interrupted, ${settled} of ${reformat.chunks} chunks settled`;
  }
  const contentModel = meta.contentModel ?? null;
  return contentModel !== null && contentModel !== reformat.model
    ? `${state}; content.md holds the output of ${contentModel}`
    : state;
}

/** What the call reports of a task it started or joined (specs/web-fetch.md#result-text, specs/web-fetch.md#details). */
export interface TaskDetails {
  readonly taskId: string | null;
  readonly joined: boolean;
  /** The task's reformat model string. */
  readonly model: string;
}

export interface StageInput {
  readonly entry: Entry;
  readonly paths: EntryPaths;
  readonly location: CacheLocation;
  readonly canonical: string;
  readonly config: WebConfig;
  /** The call's model registry: the resolution, and a standalone task's completions. */
  readonly registry: Registry;
  readonly budgetMs: number;
  readonly limits: TaskLimits;
  /** The taker's identity of the entry lock, whose `pid` the task records (specs/web-fetch.md#test-seam). */
  readonly identity: LockIdentity;
  readonly events: EventBus | undefined;
  readonly toolCallId: string | undefined;
  /** Sends a warning to the call's UI, when it has one. */
  readonly notify: ((message: string) => void) | undefined;
  readonly instance: ReformatInstance;
  /** The stage's signal: nothing starts once it fired. */
  readonly signal: AbortSignal;
}

export interface StageOutcome {
  readonly entry: Entry;
  readonly notices: readonly string[];
  readonly task: TaskDetails | null;
}

/** The `reformat` stage (specs/web-fetch.md#reformat-model, specs/web-fetch.md#reuse): the checks, then the decision hold of the entry's lock. */
export async function reformatStage(input: StageInput): Promise<StageOutcome> {
  const skip = (reason: string): StageOutcome => ({
    entry: input.entry,
    notices: [`Reformat skipped: ${reason}.`],
    task: null,
  });
  const modelString = input.config.reformatModel;
  if (modelString === undefined) {
    return skip("no reformat model is configured (web.reformatModel)");
  }
  let model: TaskModel;
  let found: ReturnType<Registry["getAll"]>[number];
  try {
    const resolved = resolveModelString(
      modelString,
      input.registry.getAll(),
      input.config.modelClasses,
    );
    found = resolved.model;
    model = {
      provider: found.provider,
      id: found.id,
      maxTokens: found.maxTokens,
      thinking: resolved.thinking,
    };
  } catch (error) {
    return skip(`reformat model ${modelString} cannot be resolved: ${errorMessage(error)}`);
  }
  if (!input.registry.hasConfiguredAuth(found)) {
    return skip(`reformat model ${modelString} has no configured auth`);
  }
  if (input.entry.extracted.trim() === "") return skip("the page has no text");
  const piDent = probe(input.events);
  const stopped = await stopPrevious(input, modelString, piDent ? input.events : undefined);
  // specs/web-fetch.md#entry-lock: the decision hold lasts until `register` or a standalone task's
  // `run` has returned; its wait ends at the stage's bound.
  return withEntryLock(input.paths.dir, () => decide(input, modelString, model, piDent, stopped), {
    signal: input.signal,
  });
}

/** Whether the call reuses the entry (specs/web-fetch.md#reuse, case 1). */
function reuses(reformat: ReformatMeta | null, modelString: string, sourceSha256: string): boolean {
  return (
    reformat !== null &&
    reformat.model === modelString &&
    reformat.sourceSha256 === sourceSha256 &&
    reformat.state === "done" &&
    !reformat.parts.some((part) => RETRIED.includes(part.result))
  );
}

/**
 * Stops a task of this process whose extraction the entry no longer has (specs/web-fetch.md#reuse, case
 * 3), and waits for it to settle, its job leaving pi-dent's job table with it: a `register` then
 * starts a new job instead of joining the doomed one. Outside the decision hold, so the task's last
 * write does not wait for the hold this call takes next.
 */
async function stopPrevious(
  input: StageInput,
  modelString: string,
  bus: EventBus | undefined,
): Promise<boolean> {
  const key = entryKey(input.paths);
  const record = recordedTask(key, bus);
  if (record === undefined) return false;
  const read = await readEntry(input.paths, input.signal);
  const entry = typeof read === "string" ? input.entry : read;
  if (
    record.sourceSha256 === entry.meta.extractedSha256 ||
    reuses(entry.meta.reformat, modelString, entry.meta.extractedSha256)
  ) {
    return false;
  }
  const stopped = record.stop();
  if (record.started) await stopped;
  // A job pi-dent never called `run` for is queued: it cannot be waited on through the task, so the
  // job table is asked until the key is free.
  if (bus !== undefined) await untilJobGone(bus, key, input.signal);
  return true;
}

/** The cases of specs/web-fetch.md#reuse, in the stage's decision hold of the entry's lock. */
async function decide(
  input: StageInput,
  modelString: string,
  model: TaskModel,
  piDent: boolean,
  stopped: boolean,
): Promise<StageOutcome> {
  const read = await readEntry(input.paths);
  const entry = typeof read === "string" ? input.entry : read;
  const reformat = entry.meta.reformat;
  const key = entryKey(input.paths);
  if (reuses(reformat, modelString, entry.meta.extractedSha256)) {
    return { entry, notices: [], task: null };
  }
  const bus = piDent ? input.events : undefined;
  const local = recordedTask(key, bus);
  const live = (): boolean => (bus === undefined ? local !== undefined : findLive(bus, key));
  const orphanMs = input.limits.orphan ?? TASK_LIMITS.orphan;
  if (reformat?.state === "running") {
    const isLive = live();
    if (!isLive && !isOrphaned(reformat, orphanMs, false, input.identity.pid)) {
      return {
        entry,
        notices: [`Reformat by ${reformat.model} is running in another process; not started.`],
        task: null,
      };
    }
  }
  // The stage passed its deadline: the call reports the timeout and starts nothing.
  if (input.signal.aborted) return { entry, notices: [], task: null };
  // specs/web-fetch.md#reuse case 3: a task of this process whose extraction this entry no longer has
  // (a refetch replaced it) is stopped first, and never joined. The stop landed before this hold; a
  // record that changed since is stopped here too, and not joined either.
  const previous =
    local !== undefined && local.sourceSha256 !== entry.meta.extractedSha256 ? local : undefined;
  if (previous !== undefined) void previous.stop();
  const stoppedPrevious = stopped || previous !== undefined;
  const record = new TaskRecord(modelString, input.budgetMs, entry.meta.extractedSha256);
  const spec: TaskSpec = {
    record,
    paths: input.paths,
    location: input.location,
    canonical: input.canonical,
    modelString,
    model,
    budgetMs: input.budgetMs,
    limits: input.limits,
    identity: input.identity,
    sourceSha256: entry.meta.extractedSha256,
    instance: input.instance,
  };
  const taskModel = previous === undefined ? (local?.model ?? modelString) : modelString;
  const notices: string[] = [];
  // The notice of case 3 belongs to a call that starts a task, not to one that joins one.
  const startedNotice = (): void => {
    if (stoppedPrevious) {
      notices.push("Reformat task for the previous extraction stopped; a new task started.");
    }
  };
  let task: TaskDetails;
  if (bus !== undefined) {
    const registered = register(bus, {
      label: `Reformat ${input.canonical} (${taskModel})`,
      key,
      toolCallId: input.toolCallId,
      run: (controller) =>
        detached(() =>
          runTask(spec, {
            registry: controller.modelRegistry,
            signal: controller.signal,
            progress: (update) => controller.progress(update),
          }),
        ).then((outcome) => outcome.settlement),
    });
    if (registered.warning !== undefined) {
      notices.push(`Reformat task registered with a warning: ${registered.warning}`);
    }
    if (!registered.joined) {
      runningTasks.set(key, record);
      startedNotice();
    }
    task = { taskId: registered.taskId, joined: registered.joined, model: taskModel };
  } else if (local === undefined || previous !== undefined) {
    runningTasks.set(key, record);
    startedNotice();
    const notify = (line: string): void => input.notify?.(`pi-dent-web-fetch: ${line}`);
    input.instance.standalone((signal) =>
      detached(async () => {
        try {
          const outcome = await runTask(spec, {
            registry: input.registry,
            signal,
            progress: undefined,
          });
          // specs/web-fetch.md#reformat-progress: standalone, `report` is the only place of the text.
          if (outcome.lastWriteFailed) notify(outcome.settlement.result.split("\n")[0] ?? "");
        } catch (error) {
          notify(`Reformat of ${input.canonical} failed: ${failureReason(error)}.`);
        }
      }),
    );
    task = { taskId: null, joined: false, model: modelString };
  } else {
    task = { taskId: null, joined: true, model: taskModel };
  }
  if (task.joined && local !== undefined) {
    if (local.model !== modelString) {
      notices.push(`Reformat by ${local.model} already running; ${modelString} not started.`);
    }
    if (local.budgetMs !== input.budgetMs) {
      notices.push(
        `Joined task ${task.taskId ?? "in this process"}; its budget of ${local.budgetMs / 1000} s is kept.`,
      );
    }
  }
  return { entry, notices, task };
}

/** What a task is given at its start (specs/web-fetch.md#reformat-task). */
interface TaskSpec {
  /** The process record of the task: ended when it ends, stopped by a later call (specs/web-fetch.md#reuse). */
  readonly record: TaskRecord;
  readonly paths: EntryPaths;
  readonly location: CacheLocation;
  readonly canonical: string;
  readonly modelString: string;
  readonly model: TaskModel;
  readonly budgetMs: number;
  readonly limits: TaskLimits;
  /** The taker's identity of the task's holds; its `pid` is the task's (specs/web-fetch.md#reformat-task). */
  readonly identity: LockIdentity;
  readonly sourceSha256: string;
  readonly instance: ReformatInstance;
}

/** The controller's parts, or standalone their stand-ins (specs/web-fetch.md#reformat-task). */
interface TaskRuntime {
  readonly registry: TaskRegistry;
  readonly signal: AbortSignal;
  readonly progress: ((update: TaskProgressUpdate) => void) | undefined;
}

interface TaskOutcome {
  readonly settlement: TaskSettlement;
  /** Whether the task's last write failed (specs/web-fetch.md#reformat-progress). */
  readonly lastWriteFailed: boolean;
}

/** Thrown by a write that finds the entry replaced (specs/web-fetch.md#reformat-task). */
class EntryReplaced extends Error {}

type StopReason =
  | { readonly kind: "complete" }
  | { readonly kind: "budget" }
  | { readonly kind: "abort"; readonly message: string }
  | { readonly kind: "replaced" }
  | { readonly kind: "failed"; readonly error: unknown };

function abortMessage(signal: AbortSignal): string {
  const reason: unknown = signal.reason;
  return reason instanceof Error ? reason.message : String(reason);
}

/** The `<reason>` of a failure (specs/web-fetch.md#reformat-progress). */
function failureReason(error: unknown): string {
  return errorMessage(error).replace(/^WebFetch: /, "");
}

/**
 * Runs one task to its settlement; the process record of the entry ends with it, and every hold of
 * the entry's lock the task took ends at the latest then (specs/web-fetch.md#entry-lock).
 */
async function runTask(spec: TaskSpec, runtime: TaskRuntime): Promise<TaskOutcome> {
  spec.record.started = true;
  const ended = new AbortController();
  const lockLines: string[] = [];
  try {
    return await withHolds(
      {
        settled: ended.signal,
        identity: spec.identity,
        limits: spec.limits,
        notice: (line) => lockLines.push(line),
      },
      () => new ReformatTask(spec, runtime, lockLines).run(),
    );
  } finally {
    ended.abort();
    const key = entryKey(spec.paths);
    if (runningTasks.get(key) === spec.record) runningTasks.delete(key);
    spec.record.end();
  }
}

class ReformatTask {
  private readonly spec: TaskSpec;
  private readonly runtime: TaskRuntime;
  private readonly order: number;
  private readonly stop = new AbortController();
  private readonly startedAt = new Date().toISOString();
  private progressAt = this.startedAt;
  private chunks: Chunk[] = [];
  private chunkShas: string[] = [];
  private parts: PartResult[] = [];
  /** Each reformatted chunk's text, as its chunk file holds it. */
  private texts: (string | undefined)[] = [];
  private unreadable = 0;
  private writes: Promise<void> = Promise.resolve();
  private reason: StopReason | undefined;
  private finished: () => void = () => {};
  /** The lines of the `.lock` removals that failed (specs/web-fetch.md#reformat-progress). */
  private readonly lockLines: readonly string[];

  constructor(spec: TaskSpec, runtime: TaskRuntime, lockLines: readonly string[]) {
    this.spec = spec;
    this.runtime = runtime;
    this.order = spec.instance.nextOrder();
    this.lockLines = lockLines;
  }

  /**
   * Runs `work` in a hold of the entry's lock (specs/web-fetch.md#entry-lock), whose wait ends when
   * `signal` fires. A failed or lost hold fails as a write with its reason.
   */
  private async hold<T>(work: () => Promise<T>, signal: AbortSignal | undefined): Promise<T> {
    try {
      return await withEntryLock(this.spec.paths.dir, work, { signal });
    } catch (error) {
      if (!(error instanceof EntryLockError)) throw error;
      throw new CacheWriteError(error.dir, error.reason, { renamed: false, cut: false });
    }
  }

  private get canonical(): string {
    return this.spec.canonical;
  }

  async run(): Promise<TaskOutcome> {
    const done = new Promise<void>((settle) => {
      this.finished = settle;
    });
    const cancelBudget = stepTimer(this.spec.budgetMs, () => this.end({ kind: "budget" }));
    // The task ends on the controller's signal (a kill or the session end), settling `cancelled` with
    // the abort reason, and on the process record's, a later call stopping it for a newer extraction:
    // that settles as a replaced entry does (specs/web-fetch.md#reuse, specs/web-fetch.md#reformat-task).
    const signals = [this.runtime.signal, this.spec.record.signal];
    const onAbort = (): void => {
      if (this.runtime.signal.aborted) {
        this.end({ kind: "abort", message: abortMessage(this.runtime.signal) });
      } else {
        this.end({ kind: "replaced" });
      }
    };
    for (const signal of signals) {
      if (signal.aborted) onAbort();
      else signal.addEventListener("abort", onAbort, { once: true });
    }
    const heartbeat = setInterval(
      () => this.enqueue(() => this.writeMeta("running")),
      this.spec.limits.heartbeat ?? TASK_LIMITS.heartbeat,
    );
    try {
      this.enqueue(() => this.begin());
      await done;
      this.stop.abort();
      await this.writes;
      return await this.settle();
    } finally {
      cancelBudget();
      clearInterval(heartbeat);
      for (const signal of signals) signal.removeEventListener("abort", onAbort);
    }
  }

  /** Ends the task with the first reason given; its completions stop. */
  private end(reason: StopReason): void {
    if (this.reason !== undefined) return;
    this.reason = reason;
    this.stop.abort();
    this.finished();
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

  /** The start: the entry read, its chunks split, their files read, and the first write. */
  private async begin(): Promise<void> {
    const { paths, sourceSha256 } = this.spec;
    // The start check and the first write are one hold; its wait ends when the task ends.
    await this.hold(async () => {
      const entry = await readEntry(paths);
      if (typeof entry === "string" || entry.meta.extractedSha256 !== sourceSha256) {
        throw new EntryReplaced();
      }
      this.chunks = splitChunks(entry.extracted, chunkBudget(this.spec.model.maxTokens));
      this.chunkShas = this.chunks.map((chunk) => sha256(chunk.text));
      this.texts = Array.from({ length: this.chunks.length });
      this.parts = await Promise.all(this.chunks.map((chunk, index) => this.initial(chunk, index)));
      await this.write(entry, "running");
    }, this.stop.signal);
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
    const file = await readChunkFile(this.spec.paths, index);
    if (file === "unreadable") this.unreadable += 1;
    if (typeof file === "string") return "pending";
    if (
      file.model !== this.spec.modelString ||
      file.sourceSha256 !== this.spec.sourceSha256 ||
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

  /** One chunk's completion, in a place of the instance; its settlement is queued as a write. */
  private async complete(index: number): Promise<void> {
    const { places } = this.spec.instance;
    if (!(await places.acquire(this.order, index, this.stop.signal))) return;
    let outcome: Outcome | "stopped";
    try {
      outcome = await completeChunk(
        this.runtime.registry,
        this.spec.model,
        this.chunks[index]?.text ?? "",
        this.stop.signal,
        this.spec.limits.chunk ?? TASK_LIMITS.chunk,
      );
    } finally {
      places.release();
    }
    if (outcome === "stopped") return;
    const settled = outcome;
    this.enqueue(() => this.settleChunk(index, settled));
  }

  /** Step 1 of specs/web-fetch.md#reformat-task: the chunk file, then `meta.json`, then progress. */
  private async settleChunk(index: number, outcome: Outcome): Promise<void> {
    const result: PartResult = "text" in outcome ? "reformatted" : outcome.reason;
    await this.hold(async () => {
      const entry = await this.readOwn();
      if (result !== "timed out" && result !== "model error" && result !== "too long") {
        const fileResult: ChunkFileResult = result;
        await writeChunkFile(this.spec.paths, index, {
          model: this.spec.modelString,
          sourceSha256: this.spec.sourceSha256,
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

  /** Step 3: `extracted.md`, `content.md` and `meta.json` with `done`. */
  private async assemble(): Promise<void> {
    await this.hold(async () => {
      const entry = await this.readOwn();
      const texts = this.chunks.map((chunk, index) => this.texts[index] ?? chunk.text);
      const joined = texts.join("\n\n");
      const content = joined === "" ? "" : `${joined}\n`;
      const finishedAt = new Date().toISOString();
      const meta = this.reformatMeta("done", finishedAt, null);
      const report = this.text(
        `Reformat of ${this.canonical} finished: ${doneState(meta)}. Read ${this.spec.paths.content}.`,
      );
      await writeEntryFiles(this.spec.location, this.spec.paths, {
        extracted: entry.extracted,
        content,
        meta: {
          ...entry.meta,
          contentModel: content === entry.extracted ? null : this.spec.modelString,
          reformat: { ...meta, report },
        },
      });
    }, this.stop.signal);
    this.end({ kind: "complete" });
  }

  /** The entry, when its `reformat` is still this task's; else it was replaced. */
  private async readOwn(): Promise<Entry> {
    const entry = await readEntry(this.spec.paths);
    const reformat = typeof entry === "string" ? null : entry.meta.reformat;
    if (
      typeof entry === "string" ||
      reformat === null ||
      reformat.model !== this.spec.modelString ||
      reformat.sourceSha256 !== this.spec.sourceSha256 ||
      reformat.startedAt !== this.startedAt
    ) {
      throw new EntryReplaced();
    }
    return entry;
  }

  /**
   * A `meta.json` write of `running` or `interrupted`, from the latest entry, which must be this
   * task's. The heartbeat's wait for the lock ends when the task ends; the last write's, `interrupted`,
   * has no bound here: its `stop` bound comes with the job module (specs/web-fetch.md#reformat-task).
   */
  private async writeMeta(state: "running" | "interrupted", report?: string): Promise<void> {
    await this.hold(
      async () => {
        const entry = await this.readOwn();
        await this.write(entry, state, report);
      },
      state === "running" ? this.stop.signal : undefined,
    );
  }

  private async write(
    entry: Entry,
    state: "running" | "interrupted",
    report?: string,
  ): Promise<void> {
    const finishedAt = state === "running" ? null : new Date().toISOString();
    await writeEntryFiles(this.spec.location, this.spec.paths, {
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
      model: this.spec.modelString,
      sourceSha256: this.spec.sourceSha256,
      state,
      pid: this.spec.identity.pid,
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
    const progress = this.runtime.progress;
    if (progress === undefined) return;
    const meta = this.reformatMeta("running", null, null);
    const counts: Record<string, number> = {
      total: meta.chunks,
      reformatted: meta.reformatted,
      pending: meta.pending,
      ...meta.kept,
    };
    progress(line === undefined ? { counts } : { line, counts });
  }

  /** The result text: the first line, the line of unreadable chunk files, `extra`, then the lock lines. */
  private text(first: string, extra: readonly string[] = []): string {
    const lines = [first];
    if (this.unreadable > 0)
      lines.push(`Unreadable reformat chunk files ignored: ${this.unreadable}.`);
    return [...lines, ...extra, ...this.lockLines].join("\n");
  }

  private stand(): string {
    const pending = this.parts.filter((part) => part === "pending").length;
    return STAND(this.chunks.length - pending, this.chunks.length, pending);
  }

  /** The settlement, after the last write of its case (specs/web-fetch.md#reformat-task). */
  private async settle(): Promise<TaskOutcome> {
    const reason = this.reason ?? { kind: "failed", error: new Error("the task ended") };
    const again = `Call WebFetch with action "reformat" again to continue.`;
    if (reason.kind === "complete") {
      const report = this.text(
        `Reformat of ${this.canonical} finished: ${doneState(this.reformatMeta("done", null, null))}. Read ${this.spec.paths.content}.`,
      );
      return { settlement: { status: "completed", result: report }, lastWriteFailed: false };
    }
    if (reason.kind === "replaced") {
      return {
        settlement: {
          status: "cancelled",
          result: this.text(
            `Reformat of ${this.canonical} stopped: the entry was replaced by a newer fetch.`,
          ),
        },
        lastWriteFailed: false,
      };
    }
    let status: TaskSettlement["status"];
    let first: string;
    if (reason.kind === "budget") {
      status = "completed";
      first = `Reformat of ${this.canonical} stopped at its time limit of ${this.spec.budgetMs / 1000} s: ${this.stand()}. ${again}`;
    } else if (reason.kind === "abort") {
      status = "cancelled";
      first = `Reformat of ${this.canonical} cancelled (${reason.message}): ${this.stand()}. ${again}`;
    } else {
      status = "failed";
      first = `Reformat of ${this.canonical} failed: ${failureReason(reason.error)}. ${this.stand()}.`;
    }
    const report = this.text(first);
    // Chunks never split (the start failed) have no state to record.
    if (this.chunks.length === 0 && this.parts.length === 0 && reason.kind === "failed") {
      return { settlement: { status, result: report }, lastWriteFailed: false };
    }
    // The result text is built again after the last write, so a `.lock` it could not remove has its line.
    try {
      await this.writeMeta("interrupted", report);
      return { settlement: { status, result: this.text(first) }, lastWriteFailed: false };
    } catch (error) {
      if (error instanceof EntryReplaced) {
        return { settlement: { status, result: this.text(first) }, lastWriteFailed: false };
      }
      const line = `Cannot record the interrupted state in ${this.spec.paths.meta}: ${failureReason(error)}.`;
      return { settlement: { status, result: this.text(first, [line]) }, lastWriteFailed: true };
    }
  }
}
