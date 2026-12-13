/**
 * A fake of pi-dent's extension task API v2 on an event bus (pi-dent-agent
 * `specs/extension-task-api.md` sections 2 to 6; specs/web-fetch.md#reuse, specs/web-fetch.md#tests):
 * it answers `probe`, `find`, `register` and `cancel`, joins, queues and settles jobs as pi-dent
 * does, and runs each job's module in the test's thread, as its worker would: it loads `module`
 * and calls its `run` with a clone of the job input and a fake controller whose `complete` runs
 * through the test's model registry. It records progress, settlements and `onEnd` calls, applies
 * the stop grace, calls `onEnd` before a queued job's start without waiting for what it returns,
 * and ends the main session as pi-dent's `session_shutdown` handler does (`endSession`).
 */

import { AsyncLocalStorage } from "node:async_hooks";

import {
  CompletionPlaces,
  standaloneComplete,
  type Complete,
  type ProgressUpdate,
  type Registry,
} from "../../lib/reformat.ts";

/** The channel pi-dent answers on (extension-task-api.md §1). */
const CHANNEL = "pi-dent:extension-task:v2";

/** The stop grace (extension-task-api.md §4.7). */
export const STOP_GRACE_MS = 1000;

export interface Settlement {
  readonly status: "completed" | "failed" | "cancelled";
  readonly result: string;
}

/** What `onEnd` got (extension-task-api.md §4.8). */
export interface EndCall extends Settlement {
  readonly started: boolean;
  readonly terminated: boolean;
}

/** A job module as the worker loads it. */
export interface JobModule {
  readonly run: (
    input: unknown,
    controller: {
      signal: AbortSignal;
      progress: (update: ProgressUpdate) => void;
      complete: Complete;
    },
  ) => unknown;
}

export interface FakeJob {
  readonly taskId: string;
  readonly key: string;
  readonly label: string;
  readonly module: string;
  /** The clone of the `register` request's input the job keeps. */
  readonly input: unknown;
  readonly progress: ProgressUpdate[];
  /** Resolves with the value the job's rows settled with. */
  readonly settled: Promise<Settlement>;
  /** Resolves with what `onEnd` got once the job left the job table and what `onEnd` returned settled. */
  readonly ended: Promise<EndCall>;
  /** Resolves once the job left the job table and `onEnd` returned, whatever it returned. */
  readonly left: Promise<void>;
  /** `performance.now()` when the rows settled; 0 before. */
  settledAt: number;
  /** Whether `run` was called (the start report); `onEnd` gets it as it stood when the job left. */
  started: boolean;
  /** The stopping job it is queued behind; `undefined` when it started at once. */
  readonly queuedAfter: FakeJob | undefined;
  /** The cause text of its first cancel. */
  cancelReason: string | undefined;
  /** Settles when the module's `run` has settled; a terminated job's `run` goes on in this thread. */
  readonly ran: Promise<unknown>;
}

type Action = "probe" | "find" | "register" | "cancel";

export interface BusOptions {
  /** The model registry the fake controller's `complete` runs through. */
  readonly registry: Registry;
  /** `probe`'s `workers`; `"pending"` until `ready` is called. Default `true`. */
  readonly workers?: boolean | "pending";
  /** No request gets a `result`: pi-dent is absent. */
  readonly silent?: boolean;
  /** Answers that replace pi-dent's for an action: the request gets what the function returns. */
  readonly answer?: Partial<Record<Action, (request: Record<string, unknown>) => unknown>>;
  /** Modules by URL, loaded instead of importing the URL; a promise loads when it fulfils. */
  readonly modules?: Readonly<Record<string, JobModule | Promise<JobModule>>>;
}

interface Internal {
  readonly job: FakeJob;
  readonly abort: AbortController;
  /** Ends a terminated job's `run`, which this thread cannot terminate. */
  readonly reap: AbortController;
  readonly onEnd: ((end: EndCall) => unknown) | undefined;
  readonly settle: (value: Settlement) => void;
  readonly end: (value: EndCall) => void;
  readonly setLeft: () => void;
  readonly setRan: (ran: Promise<unknown>) => void;
  workerStarted: boolean;
  left: boolean;
  outcome: Settlement | undefined;
  grace: ReturnType<typeof setTimeout> | undefined;
}

const FILE_URL = /^file:/;

/** The value a job settles with (extension-task-api.md §4.6). */
function settlementOf(value: unknown): Settlement {
  const get = (name: string): unknown =>
    typeof value === "object" && value !== null ? Reflect.get(value, name) : undefined;
  const status = get("status");
  const result = get("result");
  if (
    (status === "completed" || status === "failed" || status === "cancelled") &&
    typeof result === "string"
  ) {
    return { status, result };
  }
  return {
    status: "failed",
    result: "Extension task settled with an invalid value: expected { status, result }.",
  };
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export function taskBus(options: BusOptions) {
  const requests: Record<string, unknown>[] = [];
  const jobs: FakeJob[] = [];
  const internals = new Map<FakeJob, Internal>();
  /** `start tN` when a job's worker starts, `end tN` when its `onEnd` has returned. */
  const log: string[] = [];
  const endErrors: unknown[] = [];
  // pi-dent runs jobs and `onEnd` outside the emitting call's async context.
  const detached = AsyncLocalStorage.snapshot();
  const places = new CompletionPlaces();
  let workers = options.workers ?? true;
  let resolveReady: (value: boolean) => void = () => {};
  const ready =
    workers === "pending"
      ? new Promise<boolean>((settle) => {
          resolveReady = settle;
        })
      : Promise.resolve(workers);
  let called = 0;

  const of = (job: FakeJob): Internal => {
    const internal = internals.get(job);
    if (internal === undefined) throw new Error("not a job of this bus");
    return internal;
  };
  /** The jobs of a key in the job table, stopping and queued ones included (extension-task-api.md §5). */
  const live = (key: string): FakeJob[] => jobs.filter((job) => job.key === key && !of(job).left);
  const isStopping = (job: FakeJob): boolean =>
    job.cancelReason !== undefined || of(job).outcome !== undefined;
  /** The job a `register` of `key` joins: the live one that is not stopping (extension-task-api.md §3.1). */
  const joinable = (key: string): FakeJob | undefined => live(key).find((job) => !isStopping(job));

  /** Settles the job's rows once (extension-task-api.md §4.6). */
  const settleRows = (internal: Internal, value: Settlement): void => {
    if (internal.job.settledAt !== 0) return;
    internal.job.settledAt = performance.now();
    clearTimeout(internal.grace);
    internal.settle(value);
  };

  /**
   * The job leaves the job table: `onEnd`, then the start of a job queued behind it, which waits
   * for nothing `onEnd` returns (extension-task-api.md §4, §4.8). A start report after this
   * changes nothing.
   */
  const leave = (internal: Internal, terminated: boolean): void => {
    if (internal.left) return;
    internal.left = true;
    const { job } = internal;
    const started = job.started;
    queueMicrotask(() =>
      detached(() => {
        void job.settled.then((value) => {
          const end: EndCall = { ...value, started, terminated };
          let returned: unknown;
          try {
            returned = internal.onEnd?.(end);
          } catch (error) {
            endErrors.push(error);
          }
          log.push(`end ${job.taskId}`);
          internal.setLeft();
          for (const next of jobs) {
            if (next.queuedAfter === job) queueMicrotask(() => detached(() => start(of(next))));
          }
          // pi-dent does not wait for what `onEnd` returns; `ended` does, so a test can.
          void Promise.resolve(returned)
            .catch((error: unknown) => endErrors.push(error))
            .finally(() => internal.end(end));
        });
      }),
    );
  };

  /** Starts the job's worker once: loads its module and calls `run` (extension-task-api.md §4.1, §4.2). */
  const start = (internal: Internal): void => {
    if (internal.workerStarted || internal.left) return;
    internal.workerStarted = true;
    const { job } = internal;
    log.push(`start ${job.taskId}`);
    const given = options.modules?.[job.module];
    const loaded =
      given === undefined
        ? (import(job.module) as Promise<Partial<JobModule>>)
        : Promise.resolve(given);
    const ran = loaded.then(
      (module) => {
        // A worker terminated before the start report runs none of its code.
        if (internal.left) return undefined;
        const run = module?.run;
        if (typeof run !== "function") {
          finish(internal, {
            status: "failed",
            result: "Extension task could not start: the module exports no run function",
          });
          return undefined;
        }
        const signal = AbortSignal.any([internal.abort.signal, internal.reap.signal]);
        const complete = standaloneComplete(options.registry, places, 0);
        const controller = {
          signal,
          progress: (update: ProgressUpdate) => {
            if (job.settledAt === 0) job.progress.push(structuredClone(update));
          },
          // pi-dent answers `aborted` once the job was cancelled or settled (extension-task-api.md §4.5).
          complete: ((request, completion) => {
            if (job.cancelReason !== undefined || internal.outcome !== undefined) {
              return Promise.reject(new Error("aborted"));
            }
            return complete(request, {
              signal: AbortSignal.any([completion.signal, signal]),
              timeout: completion.timeout,
            });
          }) satisfies Complete,
        };
        job.started = true;
        called += 1;
        return Promise.resolve()
          .then(() => run(structuredClone(job.input), controller))
          .then(
            (value) => finish(internal, settlementOf(value)),
            (error: unknown) =>
              finish(internal, {
                status: "failed",
                result: `Extension task failed: ${messageOf(error)}`,
              }),
          );
      },
      (error: unknown) =>
        finish(internal, {
          status: "failed",
          result: `Extension task could not start: ${messageOf(error)}`,
        }),
    );
    internal.setRan(ran);
  };

  /** The outcome arrives: the rows settle and the worker is terminated, so the job leaves (extension-task-api.md §4.6). */
  const finish = (internal: Internal, value: Settlement): void => {
    if (internal.outcome !== undefined || internal.left) return;
    internal.outcome = value;
    settleRows(internal, value);
    leave(internal, false);
  };

  /** Cancels a job (extension-task-api.md §4.7): before its start it leaves at once, else its signal aborts and the grace runs. */
  const cancelJob = (internal: Internal, reason: string): void => {
    const { job } = internal;
    if (job.cancelReason !== undefined || internal.left) return;
    job.cancelReason = reason;
    if (!internal.workerStarted) {
      internal.workerStarted = true;
      internal.setRan(Promise.resolve(undefined));
      queueMicrotask(() =>
        settleRows(internal, {
          status: "cancelled",
          result: `Extension task cancelled before it started: ${reason}`,
        }),
      );
      leave(internal, false);
      return;
    }
    const error = new Error(reason);
    error.name = "AbortError";
    internal.abort.abort(error);
    internal.grace = setTimeout(() => {
      if (internal.outcome !== undefined) return;
      settleRows(internal, {
        status: "cancelled",
        result: `Extension task did not stop within ${STOP_GRACE_MS} ms of cancellation: ${reason}`,
      });
      internal.outcome = { status: "cancelled", result: reason };
      leave(internal, true);
    }, STOP_GRACE_MS);
  };

  const answerFind = (key: string) => {
    const held = live(key);
    const open = joinable(key);
    const stopping = held.length > 0 && open === undefined;
    const subject = open ?? (stopping ? held[0] : undefined);
    return {
      ok: true,
      live: held.length > 0,
      stopping,
      ...(subject?.input === undefined ? {} : { input: structuredClone(subject.input) }),
      ...(subject === undefined || subject.settledAt !== 0 ? {} : { taskId: subject.taskId }),
    };
  };

  const answerRegister = (request: Record<string, unknown>) => {
    const key = request.key;
    const module = request.module;
    if (typeof key !== "string" || key === "") {
      return { ok: false, error: "key must be a non-empty string" };
    }
    if (typeof module !== "string" || !FILE_URL.test(module)) {
      return { ok: false, error: "module must be a file: URL" };
    }
    let input: unknown;
    try {
      input = structuredClone(request.input);
    } catch {
      return { ok: false, error: "input must be a value that structured clone accepts" };
    }
    if (
      request.output !== undefined &&
      request.output !== "progress" &&
      request.output !== "discard"
    ) {
      return { ok: false, error: 'output must be "progress" or "discard"' };
    }
    const onEnd = request.onEnd;
    if (onEnd !== undefined && typeof onEnd !== "function") {
      return { ok: false, error: "onEnd must be a function" };
    }
    if (workers === "pending") return { ok: false, error: "job workers are not checked yet" };
    if (workers === false) return { ok: false, error: "job workers are not available" };
    const open = joinable(key);
    if (open !== undefined) return { ok: true, taskId: open.taskId, joined: true };
    const queuedAfter = live(key).find(isStopping);
    let settle: (value: Settlement) => void = () => {};
    let end: (value: EndCall) => void = () => {};
    let setLeft: () => void = () => {};
    let setRan: (ran: Promise<unknown>) => void = () => {};
    const job: FakeJob = {
      taskId: `t${jobs.length + 1}`,
      key,
      label: String(request.label),
      module,
      input,
      progress: [],
      settled: new Promise((resolve) => {
        settle = resolve;
      }),
      ended: new Promise((resolve) => {
        end = resolve;
      }),
      left: new Promise((resolve) => {
        setLeft = resolve;
      }),
      settledAt: 0,
      started: false,
      queuedAfter,
      cancelReason: undefined,
      ran: new Promise((resolve) => {
        setRan = (ran) => resolve(ran);
      }),
    };
    const internal: Internal = {
      job,
      abort: new AbortController(),
      reap: new AbortController(),
      onEnd:
        typeof onEnd === "function"
          ? (value) => Reflect.apply(onEnd, undefined, [value])
          : undefined,
      settle,
      end,
      setLeft,
      setRan,
      workerStarted: false,
      left: false,
      outcome: undefined,
      grace: undefined,
    };
    jobs.push(job);
    internals.set(job, internal);
    if (queuedAfter === undefined) queueMicrotask(() => detached(() => start(internal)));
    return { ok: true, taskId: job.taskId, joined: false };
  };

  const answerCancel = (request: Record<string, unknown>) => {
    const key = request.key;
    if (typeof key !== "string" || key === "") {
      return { ok: false, error: "key must be a non-empty string" };
    }
    const reason =
      typeof request.reason === "string" ? request.reason : "cancelled by its extension";
    const named = live(key);
    for (const job of named) cancelJob(of(job), reason);
    return { ok: true, cancelled: named.length > 0 };
  };

  const bus = {
    emit(channel: string, data: unknown): void {
      if (channel !== CHANNEL || typeof data !== "object" || data === null) return;
      const request = data as Record<string, unknown>;
      requests.push({ ...request });
      if (options.silent === true) return;
      const action = request.action;
      if (action !== "probe" && action !== "find" && action !== "register" && action !== "cancel") {
        return;
      }
      const override = options.answer?.[action];
      if (override !== undefined) {
        request.result = override(request);
        return;
      }
      if (action === "probe") request.result = { ok: true, api: 2, workers, ready };
      else if (action === "find") request.result = answerFind(String(request.key));
      else if (action === "register") request.result = answerRegister(request);
      else request.result = answerCancel(request);
    },
  };

  return {
    bus,
    requests,
    jobs,
    log,
    endErrors,
    /** How many jobs had their `run` called. */
    runs: () => called,
    actions: () => requests.map((request) => request.action),
    /** Finishes a pending worker check. */
    ready(value: boolean): void {
      workers = value;
      resolveReady(value);
    },
    /** Cancels a job as `Task kill` does (extension-task-api.md §4.7). */
    kill(job: FakeJob, reason = "killed with Task kill"): number {
      cancelJob(of(job), reason);
      return performance.now();
    },
    /**
     * Ends a job as the stop grace does for a worker that never sees its abort (extension-task-api.md §4.7): its rows
     * settle `cancelled`, it leaves terminated, and its `run`, which this thread cannot stop, sees
     * no abort until `reap`.
     */
    terminate(job: FakeJob, reason = "killed with Task kill"): void {
      const internal = of(job);
      if (internal.outcome !== undefined || internal.left) return;
      job.cancelReason ??= reason;
      internal.outcome = { status: "cancelled", result: reason };
      settleRows(internal, {
        status: "cancelled",
        result: `Extension task did not stop within ${STOP_GRACE_MS} ms of cancellation: ${reason}`,
      });
      leave(internal, true);
    },
    /**
     * Ends the main session as pi-dent's `session_shutdown` handler does (extension-task-api.md
     * §4.9): cancels every job with the cause of a `cancelAll`, and resolves once each has left the
     * job table and its `onEnd` has returned, waiting for nothing `onEnd` returns.
     */
    async endSession(): Promise<void> {
      const held = jobs.filter((job) => !of(job).left);
      for (const job of held) cancelJob(of(job), "its task registry ended");
      await Promise.all(held.map((job) => job.left));
    },
    /** Aborts a terminated job's `run` and waits for it to settle. */
    async reap(job: FakeJob): Promise<void> {
      of(job).reap.abort(new Error("reaped"));
      await job.ran;
    },
  };
}
