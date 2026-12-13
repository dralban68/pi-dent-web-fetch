/**
 * The client of pi-dent's extension task API v2 (specs/web-fetch.md#reuse; pi-dent-agent
 * `specs/extension-task-api.md`): `probe`, `find`, `cancel` and `register` on the event bus, each
 * answer checked against the shape of specs/web-fetch.md#reuse.
 */

import { WebFetchError } from "./errors.ts";

export const CHANNEL = "pi-dent:extension-task:v2";
export const EXTENSION = "pi-dent-web-fetch";

/** The host's event bus, `pi.events` (specs/web-fetch.md#test-seam). */
export interface EventBus {
  emit(channel: string, data: unknown): void;
}

/** The state of pi-dent's check of its job workers (`probe`'s `workers`). */
export type Workers = boolean | "pending";

/** pi-dent's `probe` answer. */
export interface Probed {
  readonly workers: Workers;
  /** Fulfils with the check's result; never rejects. */
  readonly ready: Promise<boolean>;
}

/** pi-dent's `find` answer; `input` is what the job of the key was registered with. */
export interface Found {
  readonly live: boolean;
  readonly stopping: boolean;
  readonly input: unknown;
  readonly taskId: string | undefined;
}

export interface Registered {
  readonly taskId: string;
  readonly joined: boolean;
  readonly warning: string | undefined;
}

/** What `onEnd` gets when a job has left pi-dent's job table (extension-task-api.md, job end). */
export interface JobEnd {
  readonly status: "completed" | "failed" | "cancelled";
  readonly result: string;
  readonly started: boolean;
  readonly terminated: boolean;
}

/** An answer of pi-dent that is not of the expected shape, or a refusal: `<error>` of specs/web-fetch.md#reuse. */
export class TaskApiError extends WebFetchError {
  readonly reason: string;

  constructor(reason: string) {
    super("input", `WebFetch: cannot register the reformat task: ${reason}`);
    this.name = "TaskApiError";
    this.reason = reason;
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Emits `request` and returns the `result` pi-dent set, `undefined` when none answered. */
function send(bus: EventBus, request: Record<string, unknown>): unknown {
  bus.emit(CHANNEL, request);
  return request.result;
}

/** A refusal's error, else the unexpected answer of `action`. */
function failure(result: unknown, action: string): TaskApiError {
  if (isRecord(result) && result.ok === false && typeof result.error === "string") {
    return new TaskApiError(result.error);
  }
  return new TaskApiError(`unexpected ${action} answer`);
}

/** pi-dent's answer to `probe`; `undefined` when none answered, or with no bus: tasks are standalone. */
export function probe(bus: EventBus | undefined): Probed | undefined {
  if (bus === undefined) return undefined;
  const result = send(bus, { action: "probe" });
  if (result === undefined) return undefined;
  if (
    isRecord(result) &&
    result.ok === true &&
    result.api === 2 &&
    (typeof result.workers === "boolean" || result.workers === "pending") &&
    result.ready instanceof Promise
  ) {
    return { workers: result.workers, ready: result.ready.then((ready) => ready === true) };
  }
  throw new TaskApiError("unexpected probe answer");
}

/** The live job of the entry's `key`; a `find` no one answers reports none. */
export function find(bus: EventBus, key: string): Found {
  const result = send(bus, { action: "find", extension: EXTENSION, key });
  if (result === undefined) {
    return { live: false, stopping: false, input: undefined, taskId: undefined };
  }
  if (
    isRecord(result) &&
    result.ok === true &&
    typeof result.live === "boolean" &&
    typeof result.stopping === "boolean" &&
    (result.taskId === undefined || typeof result.taskId === "string")
  ) {
    return {
      live: result.live,
      stopping: result.stopping,
      input: result.input,
      taskId: result.taskId,
    };
  }
  throw failure(result, "find");
}

/** Cancels every live job of `key` with `reason` as its cause text; one that names none fails. */
export function cancel(bus: EventBus, key: string, reason: string): void {
  const result = send(bus, { action: "cancel", extension: EXTENSION, key, reason });
  if (isRecord(result) && result.ok === true && result.cancelled === true) return;
  throw failure(result, "cancel");
}

/** Registers the job, or joins the live job of `key`; a refusal is the tool error. */
export function register(
  bus: EventBus,
  request: {
    readonly label: string;
    readonly key: string;
    readonly toolCallId: string | undefined;
    readonly module: string;
    readonly input: unknown;
    readonly onEnd: (end: JobEnd) => unknown;
  },
): Registered {
  const result = send(bus, {
    action: "register",
    extension: EXTENSION,
    label: request.label,
    key: request.key,
    ...(request.toolCallId === undefined ? {} : { toolCallId: request.toolCallId }),
    module: request.module,
    input: request.input,
    output: "progress",
    onEnd: request.onEnd,
  });
  if (
    isRecord(result) &&
    result.ok === true &&
    typeof result.taskId === "string" &&
    typeof result.joined === "boolean" &&
    (result.warning === undefined || typeof result.warning === "string")
  ) {
    return { taskId: result.taskId, joined: result.joined, warning: result.warning };
  }
  throw failure(result, "register");
}
