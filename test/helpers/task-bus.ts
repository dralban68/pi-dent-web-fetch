/**
 * A fake of pi-dent's extension task API on an event bus (specs/web-fetch.md#reuse): it answers
 * `probe`, `find` and `register` as pi-dent does, calls `run` after `emit` returns, records the
 * progress and the settled value, and kills a job as `Task kill` does.
 */

import { CHANNEL, type TaskProgressUpdate, type TaskSettlement } from "../../lib/extension-task.ts";
import type { Registry } from "../../lib/reformat.ts";

export interface FakeJob {
  readonly taskId: string;
  readonly key: string;
  readonly label: string;
  readonly progress: TaskProgressUpdate[];
  readonly abort: AbortController;
  /** Resolves with the value `run` settled with. */
  readonly settled: Promise<TaskSettlement>;
  /** `performance.now()` when the job settled. */
  settledAt: number;
}

export type BusMode = "answer" | "silent" | "refuse" | "warning" | "bad-probe";

export function taskBus(registry: Registry, mode: BusMode = "answer") {
  const requests: Record<string, unknown>[] = [];
  const jobs: FakeJob[] = [];
  let runs = 0;
  const live = (key: string): FakeJob | undefined =>
    jobs.find((job) => job.key === key && job.settledAt === 0);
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
        request.result = { ok: true, live: live(key) !== undefined };
        return;
      }
      if (request.action !== "register") return;
      if (mode === "refuse") {
        request.result = { ok: false, error: "task registry is not live: the session has ended" };
        return;
      }
      const warning =
        mode === "warning" ? { warning: "toolCallId names no tool execution of the session" } : {};
      const joined = live(key);
      if (joined !== undefined && !joined.abort.signal.aborted) {
        request.result = { ok: true, taskId: joined.taskId, joined: true, ...warning };
        return;
      }
      const run = request.run as (controller: unknown) => Promise<TaskSettlement>;
      const abort = new AbortController();
      const progress: TaskProgressUpdate[] = [];
      let settle: (value: TaskSettlement) => void = () => {};
      const job: FakeJob = {
        taskId: `t${jobs.length + 1}`,
        key,
        label: String(request.label),
        progress,
        abort,
        settled: new Promise((resolve) => {
          settle = resolve;
        }),
        settledAt: 0,
      };
      jobs.push(job);
      queueMicrotask(() => {
        runs += 1;
        void run({
          taskId: job.taskId,
          signal: abort.signal,
          progress: (update: TaskProgressUpdate) => progress.push(update),
          modelRegistry: registry,
        }).then((value) => {
          job.settledAt = performance.now();
          settle(value);
        });
      });
      request.result = { ok: true, taskId: job.taskId, joined: false, ...warning };
    },
  };
  return {
    bus,
    requests,
    jobs,
    runs: () => runs,
    /** Aborts a job's signal as `Task kill` does. */
    kill(job: FakeJob): number {
      const error = new Error("killed with Task kill");
      error.name = "AbortError";
      job.abort.abort(error);
      return performance.now();
    },
    actions: () => requests.map((request) => request.action),
  };
}
