/**
 * The client of pi-dent's extension task API (specs/web-fetch.md#reuse; pi-dent-agent
 * `specs/extension-task-api.md`): `probe`, `find` and `register` on the event bus.
 */

import { WebFetchError } from "./errors.ts";
import type { TaskRegistry } from "./reformat.ts";

export const CHANNEL = "pi-dent:extension-task:v1";
export const EXTENSION = "pi-dent-web-fetch";

/** The host's event bus, `pi.events` (specs/web-fetch.md#test-seam). */
export interface EventBus {
  emit(channel: string, data: unknown): void;
}

/** A progress update of the API: a line, the counts, or both. */
export interface TaskProgressUpdate {
  readonly line?: string;
  readonly counts?: Readonly<Record<string, number>>;
}

/** The controller pi-dent passes to `run`. */
export interface TaskController {
  readonly taskId: string;
  readonly signal: AbortSignal;
  progress(update: TaskProgressUpdate): void;
  readonly modelRegistry: TaskRegistry;
}

/** The value `run` resolves to, which settles the task. */
export interface TaskSettlement {
  readonly status: "completed" | "failed" | "cancelled";
  readonly result: string;
}

export interface Registered {
  readonly taskId: string;
  readonly joined: boolean;
  readonly warning: string | undefined;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function registerError(reason: string): WebFetchError {
  return new WebFetchError("input", `WebFetch: cannot register the reformat task: ${reason}`);
}

/** Emits `request` and returns the `result` pi-dent set, `undefined` when none answered. */
function send(bus: EventBus, request: Record<string, unknown>): unknown {
  bus.emit(CHANNEL, request);
  return request.result;
}

/** `true` when pi-dent answers `probe`; `false` for none: the task runs standalone. */
export function probe(bus: EventBus | undefined): boolean {
  if (bus === undefined) return false;
  const result = send(bus, { action: "probe" });
  if (result === undefined) return false;
  if (isRecord(result) && result.ok === true && result.api === 1) return true;
  throw registerError("unexpected probe answer");
}

/** Whether a live job has the entry's `key`. */
export function findLive(bus: EventBus, key: string): boolean {
  const result = send(bus, { action: "find", extension: EXTENSION, key });
  if (isRecord(result) && result.ok === true && typeof result.live === "boolean") {
    return result.live;
  }
  if (isRecord(result) && result.ok === false && typeof result.error === "string") {
    throw registerError(result.error);
  }
  throw registerError("unexpected find answer");
}

/** Registers the task, or joins the live job of `key`; a refusal is the tool error. */
export function register(
  bus: EventBus,
  request: {
    readonly label: string;
    readonly key: string;
    readonly toolCallId: string | undefined;
    readonly run: (controller: TaskController) => Promise<TaskSettlement>;
  },
): Registered {
  const result = send(bus, {
    action: "register",
    extension: EXTENSION,
    label: request.label,
    key: request.key,
    ...(request.toolCallId === undefined ? {} : { toolCallId: request.toolCallId }),
    run: request.run,
  });
  if (isRecord(result) && result.ok === true && typeof result.taskId === "string") {
    return {
      taskId: result.taskId,
      joined: result.joined === true,
      warning: typeof result.warning === "string" ? result.warning : undefined,
    };
  }
  if (isRecord(result) && result.ok === false && typeof result.error === "string") {
    throw registerError(result.error);
  }
  throw registerError("unexpected register answer");
}
