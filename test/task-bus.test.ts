/**
 * Tests of the fake of pi-dent's extension task API v2 (specs/web-fetch.md#tests): it answers as
 * pi-dent-agent `specs/extension-task-api.md` describes, models stopping and queued jobs, and calls
 * `onEnd` before a queued job's `run`.
 */

import assert from "node:assert/strict";
import { test } from "node:test";

import { stubRegistry } from "./helpers.ts";
import { STOP_GRACE_MS, taskBus, type JobModule, type Settlement } from "./helpers/task-bus.ts";

const CHANNEL = "pi-dent:extension-task:v2";
const MODULE = "file:///fake/job.ts";
const registry = stubRegistry(() => ({ text: "" })).registry;

/** A module whose `run` settles when the test releases the job of its input's `name`. */
function held() {
  const releases = new Map<string, (value: Settlement) => void>();
  const controllers: Record<string, unknown>[] = [];
  const module: JobModule = {
    run: (input, controller) => {
      controllers.push(controller);
      const name = String((input as { name: string }).name);
      return new Promise((settle) => releases.set(name, settle));
    },
  };
  return {
    modules: { [MODULE]: module },
    controllers,
    release: (name: string, value: Settlement) => releases.get(name)?.(value),
  };
}

function emit(
  bus: { emit(channel: string, data: unknown): void },
  request: Record<string, unknown>,
) {
  bus.emit(CHANNEL, request);
  return request.result as Record<string, unknown>;
}

const register = (name: string, onEnd?: (end: unknown) => void) => ({
  action: "register",
  extension: "pi-dent-web-fetch",
  label: `job ${name}`,
  key: "k",
  module: MODULE,
  input: { name },
  ...(onEnd === undefined ? {} : { onEnd }),
});

// specs/web-fetch.md#tests: probe, with a pending worker check, and register refused until it ends.
test("fake bus: probe answers api 2; a pending check refuses register until ready", async () => {
  const fake = taskBus({ registry, workers: "pending" });
  const probed = emit(fake.bus, { action: "probe" });
  assert.equal(probed.api, 2);
  assert.equal(probed.workers, "pending");
  assert.deepEqual(emit(fake.bus, register("a")), {
    ok: false,
    error: "job workers are not checked yet",
  });
  fake.ready(true);
  assert.equal(await probed.ready, true);
  assert.equal(emit(fake.bus, { action: "probe" }).workers, true);
});

// specs/web-fetch.md#tests: a job runs its module with a clone of its input and a controller of
// exactly signal, progress and complete; it settles with run's value, then onEnd is called.
test("fake bus: a job runs its module, joins, settles with run's value and calls onEnd", async () => {
  const h = held();
  const fake = taskBus({ registry, modules: h.modules });
  const ends: unknown[] = [];
  const first = emit(
    fake.bus,
    register("a", (end) => ends.push(end)),
  );
  assert.deepEqual(first, { ok: true, taskId: "t1", joined: false });
  assert.deepEqual(emit(fake.bus, register("b")), { ok: true, taskId: "t1", joined: true });
  const job = fake.jobs[0];
  assert.ok(job !== undefined);
  await Promise.resolve().then(() => new Promise((next) => setImmediate(next)));
  assert.deepEqual(Object.keys(h.controllers[0] ?? {}).toSorted(), [
    "complete",
    "progress",
    "signal",
  ]);
  const found = emit(fake.bus, { action: "find", extension: "pi-dent-web-fetch", key: "k" });
  assert.deepEqual(found, {
    ok: true,
    live: true,
    stopping: false,
    input: { name: "a" },
    taskId: "t1",
  });
  h.release("a", { status: "completed", result: "done" });
  assert.deepEqual(await job.settled, { status: "completed", result: "done" });
  await job.ended;
  assert.deepEqual(ends, [
    { status: "completed", result: "done", started: true, terminated: false },
  ]);
  assert.equal(
    emit(fake.bus, { action: "find", extension: "pi-dent-web-fetch", key: "k" }).live,
    false,
  );
});

// specs/web-fetch.md#tests: a register while the key's job is stopping is queued; find reports the
// stopping job; onEnd of the stopping job is called before the queued job's run.
test("fake bus: a register behind a stopping job is queued, and onEnd comes before its run", async () => {
  const h = held();
  const fake = taskBus({ registry, modules: h.modules });
  emit(
    fake.bus,
    register("a", () => {}),
  );
  await new Promise((next) => setImmediate(next));
  const cancelled = emit(fake.bus, {
    action: "cancel",
    extension: "pi-dent-web-fetch",
    key: "k",
    reason: "stop it",
  });
  assert.deepEqual(cancelled, { ok: true, cancelled: true });
  const found = emit(fake.bus, { action: "find", extension: "pi-dent-web-fetch", key: "k" });
  assert.equal(found.live, true);
  assert.equal(found.stopping, true);
  assert.deepEqual(found.input, { name: "a" });
  assert.deepEqual(emit(fake.bus, register("b")), { ok: true, taskId: "t2", joined: false });
  const [first, queued] = fake.jobs;
  assert.ok(first !== undefined && queued !== undefined);
  assert.equal(queued.queuedAfter, first);
  await new Promise((next) => setImmediate(next));
  assert.equal(queued.started, false);
  h.release("a", { status: "cancelled", result: "stopped" });
  await first.ended;
  await new Promise((next) => setImmediate(next));
  assert.deepEqual(fake.log, ["start t1", "end t1", "start t2"]);
});

// specs/web-fetch.md#tests: pi-dent does not wait for what onEnd returns; only its synchronous part
// comes before a queued job's start.
test("fake bus: a queued job starts once onEnd returned, before the promise it returned settles", async () => {
  const h = held();
  const fake = taskBus({ registry, modules: h.modules });
  let open: () => void = () => {};
  const gate = new Promise<void>((settle) => {
    open = settle;
  });
  emit(
    fake.bus,
    register("a", async () => {
      fake.log.push("onEnd returned");
      await gate;
      fake.log.push("onEnd settled");
    }),
  );
  await new Promise((next) => setImmediate(next));
  emit(fake.bus, { action: "cancel", extension: "pi-dent-web-fetch", key: "k", reason: "stop" });
  emit(fake.bus, register("b"));
  const [first, queued] = fake.jobs;
  assert.ok(first !== undefined && queued !== undefined);
  h.release("a", { status: "cancelled", result: "stopped" });
  await first.left;
  await new Promise((next) => setImmediate(next));
  assert.equal(queued.started, true);
  assert.deepEqual(fake.log, ["start t1", "onEnd returned", "end t1", "start t2"]);
  open();
  await first.ended;
  assert.deepEqual(fake.log.at(-1), "onEnd settled");
});

// specs/web-fetch.md#tests: a start report that comes after the job left sets no `started`, and a
// terminated worker runs nothing.
test("fake bus: a job that left before its module loaded never runs, and onEnd has started false", async () => {
  let load: (module: JobModule) => void = () => {};
  const loading = new Promise<JobModule>((settle) => {
    load = settle;
  });
  let runs = 0;
  const fake = taskBus({ registry, modules: { [MODULE]: loading } });
  const ends: unknown[] = [];
  emit(
    fake.bus,
    register("a", (end) => ends.push(end)),
  );
  await new Promise((next) => setImmediate(next));
  const job = fake.jobs[0];
  assert.ok(job !== undefined);
  assert.deepEqual(fake.log, ["start t1"]);
  fake.terminate(job);
  load({
    run: () => {
      runs += 1;
      return { status: "completed", result: "ran" };
    },
  });
  await job.ended;
  await job.ran;
  assert.equal(runs, 0);
  assert.equal(job.started, false);
  assert.deepEqual(ends, [
    {
      status: "cancelled",
      result: `Extension task did not stop within ${STOP_GRACE_MS} ms of cancellation: killed with Task kill`,
      started: false,
      terminated: true,
    },
  ]);
});

// specs/web-fetch.md#tests: the main session's end cancels every job; it returns once each left the
// job table and its onEnd returned, whatever onEnd's promise does.
test("fake bus: endSession cancels every job and returns once each left and its onEnd returned", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const h = held();
  const fake = taskBus({ registry, modules: h.modules });
  const ends: unknown[] = [];
  emit(
    fake.bus,
    register("a", (end) => {
      ends.push(end);
      return new Promise(() => {});
    }),
  );
  await new Promise((next) => setImmediate(next));
  const job = fake.jobs[0];
  assert.ok(job !== undefined);
  let returned = false;
  const ending = fake.endSession().then(() => {
    returned = true;
  });
  assert.equal(job.cancelReason, "its task registry ended");
  t.mock.timers.tick(STOP_GRACE_MS - 1);
  await new Promise((next) => setImmediate(next));
  assert.equal(returned, false);
  t.mock.timers.tick(1);
  await ending;
  assert.deepEqual(ends, [
    {
      status: "cancelled",
      result: `Extension task did not stop within ${STOP_GRACE_MS} ms of cancellation: its task registry ended`,
      started: true,
      terminated: true,
    },
  ]);
});

// specs/web-fetch.md#tests: a job cancelled before its start never runs; its onEnd has started false.
test("fake bus: a queued job cancelled before its start settles and ends without running", async () => {
  const h = held();
  const fake = taskBus({ registry, modules: h.modules });
  emit(fake.bus, register("a"));
  await new Promise((next) => setImmediate(next));
  const first = fake.jobs[0];
  assert.ok(first !== undefined);
  fake.kill(first);
  const ends: unknown[] = [];
  emit(
    fake.bus,
    register("b", (end) => ends.push(end)),
  );
  const queued = fake.jobs[1];
  assert.ok(queued !== undefined);
  fake.kill(queued, "never mind");
  assert.deepEqual(await queued.settled, {
    status: "cancelled",
    result: "Extension task cancelled before it started: never mind",
  });
  await queued.ended;
  assert.deepEqual(ends, [
    {
      status: "cancelled",
      result: "Extension task cancelled before it started: never mind",
      started: false,
      terminated: false,
    },
  ]);
  h.release("a", { status: "cancelled", result: "stopped" });
  await first.ended;
  assert.equal(queued.started, false);
});

// specs/web-fetch.md#tests: the stop grace settles a job that does not stop and ends it terminated.
test("fake bus: a job with no outcome one stop grace after its cancel is settled and terminated", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const h = held();
  const fake = taskBus({ registry, modules: h.modules });
  const ends: unknown[] = [];
  emit(
    fake.bus,
    register("a", (end) => ends.push(end)),
  );
  await new Promise((next) => setImmediate(next));
  const job = fake.jobs[0];
  assert.ok(job !== undefined);
  fake.kill(job);
  t.mock.timers.tick(STOP_GRACE_MS - 1);
  await new Promise((next) => setImmediate(next));
  assert.equal(job.settledAt, 0);
  t.mock.timers.tick(1);
  const result = `Extension task did not stop within ${STOP_GRACE_MS} ms of cancellation: killed with Task kill`;
  assert.deepEqual(await job.settled, { status: "cancelled", result });
  await job.ended;
  assert.deepEqual(ends, [{ status: "cancelled", result, started: true, terminated: true }]);
});
