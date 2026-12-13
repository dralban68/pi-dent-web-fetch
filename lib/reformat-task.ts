/**
 * The reformat stage and the main-thread side of its task (specs/web-fetch.md#reformat-model,
 * specs/web-fetch.md#reuse, specs/web-fetch.md#reformat-task): the checks, the choice between reuse,
 * another process and a task in one hold of the entry's lock, the job input, and the call of the
 * job module's `run` (`lib/reformat-job.ts`) in this process, standalone or as the `run` of a
 * pi-dent extension task, with a controller of the extension's own.
 */

import { AsyncLocalStorage } from "node:async_hooks";
import { randomUUID } from "node:crypto";
import { resolve } from "node:path";

import { readEntry, type Entry, type EntryPaths, type Meta, type ReformatMeta } from "./cache.ts";
import type { WebConfig } from "./config.ts";
import { errorMessage } from "./errors.ts";
import { findLive, probe, register, type EventBus } from "./extension-task.ts";
import type { CacheLocation } from "./location.ts";
import { LOCK_LIMITS, withEntryLock, type LockIdentity, type LockLimits } from "./lock.ts";
import { resolveModelString } from "./model.ts";
import {
  LAST_WRITE_FAILED,
  REPLACED_CAUSE,
  doneState,
  reuses,
  run,
  type JobController,
  type JobInput,
  type JobOutcome,
} from "./reformat-job.ts";
import {
  CompletionPlaces,
  standaloneComplete,
  type ProgressUpdate,
  type Registry,
} from "./reformat.ts";

export { doneState } from "./reformat-job.ts";

/** The durations of specs/web-fetch.md#test-seam this module and the entry lock use, in ms. */
export interface TaskLimits extends LockLimits {
  readonly chunk?: number;
  readonly heartbeat?: number;
  readonly budget?: number;
  readonly stop?: number;
  readonly orphan?: number;
}

/** `chunk`, `heartbeat`, `budget`, `stop` and `orphan` (specs/web-fetch.md#completion, specs/web-fetch.md#reformat-task, specs/web-fetch.md#reuse). */
export const TASK_LIMITS = {
  chunk: 60_000,
  heartbeat: 30_000,
  budget: 900_000,
  stop: 700,
  orphan: 90_000,
} as const;

/** The reason a standalone task's signal aborts with at `session_shutdown`. */
const SESSION_ENDED = "the session ended";

/**
 * Runs work in the async context of this module's load: a task started inside a call holds none of
 * its holds of the entry's lock and is not bounded by its settlement (specs/web-fetch.md#entry-lock).
 */
const detached = AsyncLocalStorage.snapshot();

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
    if (!this.stopper.signal.aborted) this.stopper.abort(new Error(REPLACED_CAUSE));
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
  /** The cache location; the task needs none: its writes go to an existing entry. */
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
  let model: ResolvedModel;
  let found: ReturnType<Registry["getAll"]>[number];
  try {
    const resolved = resolveModelString(
      modelString,
      input.registry.getAll(),
      input.config.modelClasses,
    );
    found = resolved.model;
    // specs/web-fetch.md#reformat-model: a task holds no model object.
    model = {
      provider: found.provider,
      id: found.id,
      maxTokens: found.maxTokens,
      reasoning:
        resolved.thinking === undefined || resolved.thinking === "off" ? null : resolved.thinking,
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

/** What a call keeps of its resolved model: the job input's fields (specs/web-fetch.md#reformat-task). */
interface ResolvedModel {
  readonly provider: string;
  readonly id: string;
  readonly maxTokens: number;
  readonly reasoning: string | null;
}

/** A duration of the job input: rounded up to a whole millisecond, at least 1 (specs/web-fetch.md#reformat-task). */
const wholeMs = (ms: number): number => Math.max(1, Math.ceil(ms));

/** The job input of a task the call starts (specs/web-fetch.md#reformat-task). */
function jobInput(
  input: StageInput,
  modelString: string,
  model: ResolvedModel,
  sourceSha256: string,
): JobInput {
  const { limits } = input;
  return {
    jobId: randomUUID(),
    entry: entryKey(input.paths),
    canonicalUrl: input.canonical,
    model: modelString,
    ...model,
    budget: input.budgetMs,
    sourceSha256,
    pid: input.identity.pid,
    limits: {
      chunk: wholeMs(limits.chunk ?? TASK_LIMITS.chunk),
      heartbeat: wholeMs(limits.heartbeat ?? TASK_LIMITS.heartbeat),
      stop: wholeMs(limits.stop ?? TASK_LIMITS.stop),
      lockRefresh: wholeMs(limits.lockRefresh ?? LOCK_LIMITS.lockRefresh),
      lockLease: wholeMs(limits.lockLease ?? LOCK_LIMITS.lockLease),
    },
  };
}

/**
 * Calls the job module's `run` in this process with `controller` (specs/web-fetch.md#reformat-task),
 * outside the call's holds of the entry's lock; the process record of the entry ends with it.
 */
function runRecorded(
  record: TaskRecord,
  key: string,
  input: JobInput,
  controller: JobController,
): Promise<JobOutcome> {
  record.started = true;
  return detached(() => run(input, controller)).finally(() => {
    if (runningTasks.get(key) === record) runningTasks.delete(key);
    record.end();
  });
}

/** The `<reason>` of a failure (specs/web-fetch.md#reformat-progress). */
function failureReason(error: unknown): string {
  return errorMessage(error).replace(/^WebFetch: /, "");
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
  model: ResolvedModel,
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
  const job = jobInput(input, modelString, model, entry.meta.extractedSha256);
  const { places } = input.instance;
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
      // Until pi-dent runs the job in its worker (API v2), its v1 `run` runs it here: the
      // controller adapts v1's signal and progress, and completes through v1's model registry.
      run: (v1) =>
        runRecorded(record, key, job, {
          signal: AbortSignal.any([v1.signal, record.signal]),
          progress: (update: ProgressUpdate) => v1.progress(update),
          complete: standaloneComplete(v1.modelRegistry, places, input.instance.nextOrder()),
        }),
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
    // specs/web-fetch.md#reformat-task: the standalone controller, its signal aborted at
    // `session_shutdown` and by a later call's stop (case 3), its `progress` doing nothing.
    input.instance.standalone(async (signal) => {
      try {
        const outcome = await runRecorded(record, key, job, {
          signal: AbortSignal.any([signal, record.signal]),
          progress: () => {},
          complete: standaloneComplete(input.registry, places, input.instance.nextOrder()),
        });
        // specs/web-fetch.md#reformat-progress: standalone, `report` is the only place of the text.
        const lines = outcome.result.split("\n");
        if (lines.some((line) => line.startsWith(LAST_WRITE_FAILED))) notify(lines[0] ?? "");
      } catch (error) {
        notify(`Reformat of ${input.canonical} failed: ${failureReason(error)}.`);
      }
    });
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
