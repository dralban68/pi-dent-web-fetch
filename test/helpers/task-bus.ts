/**
 * A fake of pi-dent's extension task API on an event bus (pi-dent-agent
 * `specs/extension-task-api.md` sections 2 to 5; specs/web-fetch.md#reuse): it answers `probe` and
 * `find`, joins, queues and settles jobs as pi-dent does, calls `run` in a microtask, records the
 * progress and the settled value, and kills a job as `Task kill` does, stop grace included.
 */

import { CHANNEL, type TaskProgressUpdate, type TaskSettlement } from "../../lib/extension-task.ts";
import type { Registry } from "../../lib/reformat.ts";

/** The stop grace of pi-dent-agent `specs/extension-task-api.md`, cancellation and stop grace. */
export const STOP_GRACE_MS = 1000;

export interface FakeJob {
  readonly taskId: string;
  readonly key: string;
  readonly label: string;
  readonly progress: TaskProgressUpdate[];
  readonly abort: AbortController;
  /** Resolves with the value the job settled with, when it leaves the job table. */
  readonly settled: Promise<TaskSettlement>;
  /** `performance.now()` when the job left the job table; 0 while it is in it. */
  settledAt: number;
  /** Whether `run` was called for it: a job cancelled while queued never runs. */
  started: boolean;
  /** The stopping job it is queued behind; `undefined` when it started at once. */
  queuedAfter: FakeJob | undefined;
}

export type BusMode = "answer" | "silent" | "refuse" | "warning" | "bad-probe";

type Run = (controller: {
  taskId: string;
  signal: AbortSignal;
  progress: (update: TaskProgressUpdate) => void;
  modelRegistry: Registry;
}) => Promise<TaskSettlement>;

/** The value a job settles with (pi-dent-agent `specs/extension-task-api.md`, settlement). */
function settlementOf(value: unknown): TaskSettlement {
  const record =
    typeof value === "object" && value !== null ? (value as Record<string, unknown>) : {};
  const status = record.status;
  if (
    (status === "completed" || status === "failed" || status === "cancelled") &&
    typeof record.result === "string"
  ) {
    return { status, result: record.result };
  }
  return {
    status: "failed",
    result: "Extension task settled with an invalid value: expected { status, result }.",
  };
}

export function taskBus(registry: Registry, mode: BusMode = "answer") {
  const requests: Record<string, unknown>[] = [];
  const jobs: FakeJob[] = [];
  const runs = new Map<FakeJob, Run>();
  const settling = new Map<FakeJob, (value: TaskSettlement) => void>();
  const graces = new Map<FakeJob, ReturnType<typeof setTimeout>>();
  let called = 0;

  /** The jobs of a key still in the job table, stopping and queued ones included (extension-task-api.md §5). */
  const held = (key: string): FakeJob[] =>
    jobs.filter((job) => job.key === key && job.settledAt === 0);

  /** The job a request of `key` joins: the live one that is not stopping (extension-task-api.md §3.1). */
  const joinable = (key: string): FakeJob | undefined =>
    held(key).find((job) => !job.abort.signal.aborted);

  /** The job leaves the job table, settling every row with `value` (extension-task-api.md §4.3, §4.4). */
  const leave = (job: FakeJob, value: TaskSettlement): void => {
    if (job.settledAt !== 0) return;
    job.settledAt = performance.now();
    const grace = graces.get(job);
    if (grace !== undefined) clearTimeout(grace);
    graces.delete(job);
    settling.get(job)?.(value);
    // A queued job's `run` is called in a microtask once the job it waits for left (extension-task-api.md §4).
    for (const next of jobs) {
      if (next.queuedAfter !== job || next.started || next.settledAt !== 0) continue;
      queueMicrotask(() => start(next));
    }
  };

  /** Calls the job's `run`, once, and settles the job with its value (extension-task-api.md §4, §4.3). */
  const start = (job: FakeJob): void => {
    const run = runs.get(job);
    if (run === undefined || job.started || job.settledAt !== 0) return;
    job.started = true;
    called += 1;
    const controller = {
      taskId: job.taskId,
      signal: job.abort.signal,
      progress: (update: TaskProgressUpdate) => job.progress.push(update),
      modelRegistry: registry,
    };
    void Promise.resolve()
      .then(() => run(controller))
      .then(
        (value) => leave(job, settlementOf(value)),
        (error: unknown) =>
          leave(job, {
            status: "failed",
            result: `Extension task failed: ${error instanceof Error ? error.message : String(error)}`,
          }),
      );
  };

  const bus = {
    emit(channel: string, data: unknown): void {
      if (channel !== CHANNEL || typeof data !== "object" || data === null) return;
      const request = data as Record<string, unknown>;
      requests.push({ ...request });
      if (mode === "silent") return;
      if (request.action === "probe") {
        request.result = mode === "bad-probe" ? { ok: true, api: 2 } : { ok: true, api: 1 };
        return;
      }
      const key = String(request.key);
      if (request.action === "find") {
        request.result = { ok: true, live: held(key).length > 0 };
        return;
      }
      if (request.action !== "register") return;
      if (mode === "refuse") {
        request.result = { ok: false, error: "task registry is not live: the session has ended" };
        return;
      }
      const warning =
        mode === "warning" ? { warning: "toolCallId names no tool execution of the session" } : {};
      const joined = joinable(key);
      if (joined !== undefined) {
        request.result = { ok: true, taskId: joined.taskId, joined: true, ...warning };
        return;
      }
      const stopping = held(key).find((job) => job.abort.signal.aborted);
      let settle: (value: TaskSettlement) => void = () => {};
      const job: FakeJob = {
        taskId: `t${jobs.length + 1}`,
        key,
        label: String(request.label),
        progress: [],
        abort: new AbortController(),
        settled: new Promise((resolve) => {
          settle = resolve;
        }),
        settledAt: 0,
        started: false,
        // A job whose key equals that of a stopping live job is queued (extension-task-api.md §4).
        queuedAfter: stopping,
      };
      jobs.push(job);
      settling.set(job, settle);
      const run = request.run;
      if (typeof run === "function") runs.set(job, run as Run);
      if (stopping === undefined) queueMicrotask(() => start(job));
      request.result = { ok: true, taskId: job.taskId, joined: false, ...warning };
    },
  };
  return {
    bus,
    requests,
    jobs,
    /** How many jobs had their `run` called. */
    runs: () => called,
    /**
     * Cancels a job as `Task kill` does (extension-task-api.md §4.4): a job whose `run` was not called leaves the job table
     * at once, else its signal aborts and its stop grace is armed.
     */
    kill(job: FakeJob): number {
      const error = new Error("killed with Task kill");
      error.name = "AbortError";
      if (job.settledAt === 0 && !job.started) {
        leave(job, {
          status: "cancelled",
          result: `Extension task cancelled before it started: ${error.message}`,
        });
        return performance.now();
      }
      job.abort.abort(error);
      if (job.settledAt === 0 && !graces.has(job)) {
        graces.set(
          job,
          setTimeout(
            () =>
              leave(job, {
                status: "cancelled",
                result: `Extension task did not stop within ${STOP_GRACE_MS} ms of cancellation: ${error.message}`,
              }),
            STOP_GRACE_MS,
          ),
        );
      }
      return performance.now();
    },
    actions: () => requests.map((request) => request.action),
  };
}
