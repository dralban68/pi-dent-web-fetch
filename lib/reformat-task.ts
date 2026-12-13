/**
 * The reformat stage and the main-thread side of its task (specs/web-fetch.md#reformat-model,
 * specs/web-fetch.md#reuse, specs/web-fetch.md#reformat-task): the checks, pi-dent's `probe`, the
 * choice between reuse, another process, stopping a task and starting or joining one in one hold
 * of the entry's lock, the job input, the `register` of the job module (`lib/reformat-job.ts`) with
 * pi-dent, or its `run` in this process standalone, and the job's `onEnd` handler.
 */

import { AsyncLocalStorage } from "node:async_hooks";
import { randomUUID } from "node:crypto";
import { dirname, join, resolve } from "node:path";

import {
  pathsOfEntry,
  readEntry,
  writeEntryFiles,
  type Entry,
  type EntryPaths,
  type Meta,
  type ReformatMeta,
} from "./cache.ts";
import type { WebConfig } from "./config.ts";
import { errorMessage } from "./errors.ts";
import {
  TaskApiError,
  cancel,
  find,
  probe,
  register,
  type EventBus,
  type JobEnd,
} from "./extension-task.ts";
import type { CacheLocation } from "./location.ts";
import {
  EntryLockError,
  LOCK_LIMITS,
  breakJobLocks,
  withEntryLock,
  withHolds,
  type LockIdentity,
  type LockLimits,
} from "./lock.ts";
import { resolveModelString } from "./model.ts";
import {
  LAST_WRITE_FAILED,
  REPLACED_CAUSE,
  doneState,
  reuses,
  run,
  type JobInput,
} from "./reformat-job.ts";
import { CompletionPlaces, standaloneComplete, type Registry } from "./reformat.ts";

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

/** The job module pi-dent's worker loads (specs/web-fetch.md#reuse). */
export const JOB_MODULE = new URL("./reformat-job.ts", import.meta.url).href;

/** The reason a standalone task's signal aborts with at `session_shutdown`. */
const SESSION_ENDED = "the session ended";

const WORKERS_NOTICE = "Reformat runs in this process: pi-dent job workers are not available.";
const STOPPED_NOTICE = "Reformat task for the previous extraction stopped; a new task started.";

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
  /** Whether `shutdown` was called: the calls' contexts can be stale from then. */
  readonly ended: boolean;
  /** Resolves once every standalone task started so far has settled. */
  idle(): Promise<void>;
}

export function createReformatInstance(): ReformatInstance {
  const places = new CompletionPlaces();
  const tasks = new Map<AbortController, Promise<unknown>>();
  let order = 0;
  let ended = false;
  return {
    places,
    get ended() {
      return ended;
    },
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
      ended = true;
      const running = [...tasks.entries()];
      for (const [controller] of running) controller.abort(new Error(SESSION_ENDED));
      await Promise.allSettled(running.map(([, task]) => task));
    },
    async idle() {
      await Promise.allSettled(tasks.values());
    },
  };
}

/** The process's record of a standalone task (specs/web-fetch.md#reuse): its job input, and its stop (case 3). */
interface StandaloneTask {
  readonly input: JobInput;
  readonly stop: AbortController;
}

/** The standalone tasks, kept once per process by the entry key, whichever extension instance started them. */
const RUNNING_KEY = Symbol.for("pi-dent-web-fetch:reformat-tasks.v2");
function processRecord(): Map<string, StandaloneTask> {
  const held: unknown = Reflect.get(globalThis, RUNNING_KEY);
  if (held instanceof Map) return held;
  const fresh = new Map<string, StandaloneTask>();
  Reflect.set(globalThis, RUNNING_KEY, fresh);
  return fresh;
}
const runningTasks = processRecord();

/** The entry key of specs/web-fetch.md#reuse: the absolute path of the entry directory. */
export function entryKey(paths: EntryPaths): string {
  return resolve(paths.dir);
}

/**
 * Whether a task runs for the entry (specs/web-fetch.md#reuse): a standalone task of this process,
 * or a live job by `find`, which no answer makes none. An unexpected answer throws `TaskApiError`.
 */
export function taskRunsFor(key: string, bus: EventBus | undefined): boolean {
  if (runningTasks.has(key)) return true;
  return bus !== undefined && find(bus, key).live;
}

/**
 * Whether a `running` state is orphaned (specs/web-fetch.md#reuse), `live` telling whether a task
 * runs for the entry and `pid` being this process's id: a state of this process's id with no task
 * running for it is orphaned at once.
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
  /**
   * Called with the outcome once the decision started or joined a task, before the decision hold
   * ends: the call reports that task even when its deadline passes while the hold is released.
   */
  readonly decided?: ((outcome: StageOutcome) => void) | undefined;
}

export interface StageOutcome {
  readonly entry: Entry;
  readonly notices: readonly string[];
  readonly task: TaskDetails | null;
  /** Whether a task runs for the entry, when the decision asked (specs/web-fetch.md#reuse). */
  readonly live?: boolean | undefined;
}

/** What a call keeps of its resolved model: the job input's fields (specs/web-fetch.md#reformat-task). */
interface ResolvedModel {
  readonly provider: string;
  readonly id: string;
  readonly maxTokens: number;
  readonly reasoning: string | null;
}

/** pi-dent as the call found it: its bus, and whether its job workers are available. */
interface PiDent {
  readonly bus: EventBus;
  readonly workers: boolean;
}

/** The `reformat` stage (specs/web-fetch.md#reformat-model, specs/web-fetch.md#reuse): the checks, the `probe`, then the decision hold of the entry's lock. */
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
  const probed = probe(input.events);
  let piDent: PiDent | undefined;
  if (probed !== undefined && input.events !== undefined) {
    // specs/web-fetch.md#reuse: a pending check is awaited before the lock, within the stage.
    const workers =
      probed.workers === "pending" ? await untilReady(probed.ready, input.signal) : probed.workers;
    piDent = { bus: input.events, workers };
  }
  // specs/web-fetch.md#entry-lock: the decision hold lasts until `register` or a standalone task's
  // `run` has returned; its wait ends at the stage's bound.
  return withEntryLock(
    input.paths.dir,
    async () => {
      const outcome = await decide(input, modelString, model, piDent);
      if (outcome.task !== null) input.decided?.(outcome);
      return outcome;
    },
    { signal: input.signal },
  );
}

/** `ready`'s value, or a rejection once the stage's signal fired: the stage then fails at its bound. */
function untilReady(ready: Promise<boolean>, signal: AbortSignal): Promise<boolean> {
  return new Promise<boolean>((settle, fail) => {
    const onAbort = (): void => fail(new Error("the reformat stage ended"));
    if (signal.aborted) onAbort();
    else signal.addEventListener("abort", onAbort, { once: true });
    void ready.then((value) => {
      signal.removeEventListener("abort", onAbort);
      settle(value);
    });
  });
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
      orphan: wholeMs(limits.orphan ?? TASK_LIMITS.orphan),
      lockRefresh: wholeMs(limits.lockRefresh ?? LOCK_LIMITS.lockRefresh),
      lockLease: wholeMs(limits.lockLease ?? LOCK_LIMITS.lockLease),
    },
  };
}

/** Whether `find`'s `input` is a job input this module registered: what a joining call reads of it. */
function isJobInput(value: unknown): value is JobInput {
  return (
    typeof value === "object" &&
    value !== null &&
    "jobId" in value &&
    typeof value.jobId === "string" &&
    "model" in value &&
    typeof value.model === "string" &&
    "sourceSha256" in value &&
    typeof value.sourceSha256 === "string" &&
    "budget" in value &&
    typeof value.budget === "number"
  );
}

/** The `<reason>` of a failure (specs/web-fetch.md#reformat-progress). */
function failureReason(error: unknown): string {
  return errorMessage(error).replace(/^WebFetch: /, "");
}

/**
 * The cases of specs/web-fetch.md#reuse, in the stage's decision hold of the entry's lock: after the
 * read of `reformat`, `find`, any `cancel` and `register` are emitted in one synchronous run.
 */
async function decide(
  input: StageInput,
  modelString: string,
  model: ResolvedModel,
  piDent: PiDent | undefined,
): Promise<StageOutcome> {
  const read = await readEntry(input.paths);
  const entry = typeof read === "string" ? input.entry : read;
  const reformat = entry.meta.reformat;
  const sha = entry.meta.extractedSha256;
  if (reuses(reformat, modelString, sha)) return { entry, notices: [], task: null };
  // The stage passed its deadline: the call reports the timeout and starts nothing.
  if (input.signal.aborted) return { entry, notices: [], task: null };
  const key = entryKey(input.paths);
  const bus = piDent?.workers === true ? piDent.bus : undefined;
  let local = runningTasks.get(key);
  const jobs = bus === undefined ? undefined : find(bus, key);
  const live = local !== undefined || jobs?.live === true;
  // The running task's job input: the process's record, else that of a job that is not stopping.
  let running = local?.input;
  if (running === undefined && jobs?.live === true && !jobs.stopping) {
    if (!isJobInput(jobs.input)) throw new TaskApiError("unexpected find answer");
    running = jobs.input;
  }
  const orphanMs = input.limits.orphan ?? TASK_LIMITS.orphan;
  // Case 2: another process reformats the entry.
  if (reformat?.state === "running" && !live) {
    if (!isOrphaned(reformat, orphanMs, false, input.identity.pid)) {
      return {
        entry,
        notices: [`Reformat by ${reformat.model} is running in another process; not started.`],
        task: null,
        live: false,
      };
    }
  }
  const notices: string[] = [];
  // Case 3: the running task reformats an extraction a refetch replaced; it is stopped, never joined.
  let stopped = false;
  if (running !== undefined && running.sourceSha256 !== sha) {
    if (local !== undefined) {
      runningTasks.delete(key);
      local.stop.abort(new Error(REPLACED_CAUSE));
      local = undefined;
    } else if (bus !== undefined) {
      cancel(bus, key, REPLACED_CAUSE);
    }
    running = undefined;
    stopped = true;
  }
  const job = jobInput(input, modelString, model, sha);
  const standaloneNotice = piDent?.workers === false ? [WORKERS_NOTICE] : [];
  // Case 4: a standalone task of this process is joined, even when pi-dent's workers are available.
  let task: TaskDetails;
  if (local !== undefined) {
    task = { taskId: null, joined: true, model: local.input.model };
    notices.push(...standaloneNotice);
  } else if (bus === undefined) {
    startStandalone(input, key, job);
    if (stopped) notices.push(STOPPED_NOTICE);
    notices.push(...standaloneNotice);
    task = { taskId: null, joined: false, model: modelString };
  } else {
    const taskModel = running?.model ?? modelString;
    const registered = register(bus, {
      label: `Reformat ${input.canonical} (${taskModel})`,
      key,
      toolCallId: input.toolCallId,
      module: JOB_MODULE,
      input: job,
      // pi-dent does not wait for the promise; it rejects only to report failures with no UI.
      onEnd: (end) => detached(() => onJobEnd(input, job, bus, end)),
    });
    if (registered.warning !== undefined) {
      notices.push(`Reformat task registered with a warning: ${registered.warning}`);
    }
    if (!registered.joined && stopped) notices.push(STOPPED_NOTICE);
    task = {
      taskId: registered.taskId,
      joined: registered.joined,
      model: registered.joined ? taskModel : modelString,
    };
  }
  if (task.joined && running !== undefined) {
    if (running.model !== modelString) {
      notices.push(`Reformat by ${running.model} already running; ${modelString} not started.`);
    }
    if (running.budget !== input.budgetMs) {
      notices.push(
        `Joined task ${task.taskId ?? "in this process"}; its budget of ${running.budget / 1000} s is kept.`,
      );
    }
  }
  return { entry, notices, task, live };
}

/**
 * Calls the job module's `run` in this process (specs/web-fetch.md#reformat-task), outside the
 * call's holds of the entry's lock, with the standalone controller: its signal aborted at
 * `session_shutdown` and by a later call's stop (case 3), its `progress` doing nothing. The process
 * record of the entry lasts until `run` settles or the task is stopped.
 */
function startStandalone(input: StageInput, key: string, job: JobInput): void {
  const record: StandaloneTask = { input: job, stop: new AbortController() };
  runningTasks.set(key, record);
  // specs/web-fetch.md#reformat-progress: with no UI, a process warning.
  const notify = (line: string): void => {
    const text = `pi-dent-web-fetch: ${line}`;
    if (input.notify === undefined) process.emitWarning(text);
    else input.notify(text);
  };
  const complete = standaloneComplete(
    input.registry,
    input.instance.places,
    input.instance.nextOrder(),
  );
  input.instance.standalone(async (signal) => {
    try {
      const outcome = await detached(() =>
        run(job, {
          signal: AbortSignal.any([signal, record.stop.signal]),
          progress: () => {},
          complete,
        }),
      );
      // specs/web-fetch.md#reformat-progress: standalone, `report` is the only place of the text.
      const lines = outcome.result.split("\n");
      if (lines.some((line) => line.startsWith(LAST_WRITE_FAILED))) notify(lines[0] ?? "");
    } catch (error) {
      notify(`Reformat of ${input.canonical} failed: ${failureReason(error)}.`);
    } finally {
      if (runningTasks.get(key) === record) runningTasks.delete(key);
    }
  });
}

/** The fields of `onEnd`'s argument, as pi-dent gives them (extension-task-api.md, job end). */
function jobEnd(value: unknown): JobEnd {
  const get = (name: string): unknown =>
    typeof value === "object" && value !== null ? Reflect.get(value, name) : undefined;
  const status = get("status");
  const result = get("result");
  return {
    status: status === "completed" || status === "cancelled" ? status : "failed",
    result: typeof result === "string" ? result : "",
    started: get("started") === true,
    terminated: get("terminated") === true,
  };
}

/**
 * The `onEnd` handler of a job (specs/web-fetch.md#reformat-task), on the main thread: breaks the
 * locks the job left before it returns, then records `interrupted` for a job that started and left
 * `running` with no task running for the entry; reports a job that could not start and every
 * failure through `notify`, or, when the registering call had no UI or this extension's
 * `session_shutdown` has run, by rejecting with them once done.
 */
async function onJobEnd(
  input: StageInput,
  job: JobInput,
  bus: EventBus,
  value: unknown,
): Promise<void> {
  const failures: string[] = [];
  // pi-dent starts a job queued behind this one once the handler returns: up to its first wait,
  // `endJob` breaks the job's locks with synchronous calls.
  await endJob(input, job, bus, jobEnd(value), (line) => {
    // After `session_shutdown`, the registering call's context can be stale.
    if (input.notify === undefined || input.instance.ended) failures.push(line);
    else input.notify(`pi-dent-web-fetch: ${line}`);
  });
  // pi-dent reports the rejection as its diagnostic.
  if (failures.length > 0) throw new Error(failures.join("\n"));
}

/** The work of `onJobEnd`, each failure given to `notify`. */
async function endJob(
  input: StageInput,
  job: JobInput,
  bus: EventBus,
  end: JobEnd,
  notify: (line: string) => void,
): Promise<void> {
  const paths = pathsOfEntry(job.entry);
  const scope = {
    identity: input.identity,
    limits: { lockRefresh: job.limits.lockRefresh, lockLease: job.limits.lockLease },
  };
  try {
    // Its synchronous part runs before this handler's first wait.
    await breakJobLocks(paths.dir, job.jobId, scope);
  } catch (error) {
    const reason = error instanceof EntryLockError ? error.reason : errorMessage(error);
    notify(`Cannot remove the lock ${join(paths.dir, ".lock")}: ${reason}.`);
  }
  if (!end.started) {
    // The job could not start: the entry is unchanged.
    if (end.status === "failed") notify(end.result);
    return;
  }
  const runs = (): boolean => taskRunsFor(job.entry, bus);
  try {
    if (runs()) return;
    await withHolds({ ...scope, endedJob: job.jobId, notice: notify }, () =>
      withEntryLock(
        paths.dir,
        async () => {
          if (runs()) return;
          const read = await readEntry(paths);
          if (typeof read === "string") return;
          const reformat = read.meta.reformat;
          if (
            reformat === null ||
            reformat.state !== "running" ||
            reformat.model !== job.model ||
            reformat.sourceSha256 !== job.sourceSha256 ||
            reformat.pid !== job.pid
          ) {
            return;
          }
          const now = new Date().toISOString();
          await writeEntryFiles({ dir: dirname(dirname(paths.dir)), owned: false }, paths, {
            extracted: read.extracted,
            content: read.content,
            meta: {
              ...read.meta,
              contentModel: read.meta.contentModel ?? null,
              reformat: {
                ...reformat,
                state: "interrupted",
                updatedAt: now,
                finishedAt: now,
                report: end.result,
              },
            },
          });
        },
        // specs/web-fetch.md#entry-lock: the handler waits at most twice `lockLease`.
        { signal: AbortSignal.timeout(2 * job.limits.lockLease), read: true },
      ),
    );
  } catch (error) {
    if (error instanceof TaskApiError) {
      notify(`Cannot ask pi-dent for the reformat task: ${error.reason}.`);
      return;
    }
    // specs/web-fetch.md#entry-lock: a wait that ended gives the held-lock reason as it is.
    const reason = error instanceof EntryLockError ? error.reason : failureReason(error);
    notify(`Cannot record the interrupted state in ${paths.meta}: ${reason}.`);
  }
}
