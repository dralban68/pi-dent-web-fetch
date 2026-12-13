/**
 * The entry lock (specs/web-fetch.md#entry-lock): `.lock` in the entry directory, a lease shared by
 * every thread and process that uses the cache directory, broken by one taker at a time through
 * `.lock.break`. Within one thread, holds of one entry are granted in the order asked, through a
 * record on `globalThis` that every copy of this module loaded in the thread shares.
 */

import { AsyncLocalStorage } from "node:async_hooks";
import { randomUUID } from "node:crypto";
import { closeSync, openSync, readFileSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { open, readFile, stat, unlink, utimes } from "node:fs/promises";
import { join, resolve } from "node:path";
import { threadId } from "node:worker_threads";

import { WebFetchError, errorMessage } from "./errors.ts";

/** `lockRefresh` and `lockLease` of specs/web-fetch.md#entry-lock, in ms. */
export const LOCK_LIMITS = { lockRefresh: 1000, lockLease: 10_000 } as const;

/** The longest interval between two checks of a live `.lock` (specs/web-fetch.md#entry-lock). */
const POLL_MS = 50;

/** The `<reason>` of a lost hold (specs/web-fetch.md#entry-lock). */
export const LOCK_LOST = "the lock was lost";

/** The taker's identity of the holder record (specs/web-fetch.md#test-seam). */
export interface LockIdentity {
  readonly pid: number;
  readonly thread: number;
}

/** The durations of specs/web-fetch.md#test-seam this module uses, in ms. */
export interface LockLimits {
  readonly lockRefresh?: number;
  readonly lockLease?: number;
}

/** The holder record of `.lock` and `.lock.break` (specs/web-fetch.md#entry-lock). */
export interface HolderRecord {
  readonly pid: number;
  readonly thread: number;
  /** The job input's `jobId` for a hold of a job, else null. */
  readonly job: string | null;
  readonly token: string;
  readonly takenAt: string;
}

/**
 * The holds of one call or task (specs/web-fetch.md#entry-lock): who takes them, and when they end
 * at the latest.
 */
export interface HoldScope {
  /** Fires when the call or task settles: every hold of the scope ends then, whatever its work does. */
  readonly settled?: AbortSignal | undefined;
  /** `process.pid` and this thread's `threadId` when absent. */
  readonly identity?: LockIdentity | undefined;
  readonly limits?: LockLimits | undefined;
  /** The job input's `jobId`, for the holds of a job. */
  readonly job?: string | null | undefined;
  /** For the `onEnd` handler: the `jobId` of the job that ended, whose `.lock` and `.lock.break` are dead. */
  readonly endedJob?: string | undefined;
  /** Reports a `.lock` that could not be removed; a process warning when absent. */
  readonly notice?: ((text: string) => void) | undefined;
}

export interface HoldOptions {
  /** Ends the wait for the lock; the work, once it holds the lock, is not bounded by it. */
  readonly signal?: AbortSignal | undefined;
  /** A read: it takes no lock when the entry directory does not exist. */
  readonly read?: boolean | undefined;
}

/** A failed or lost hold (specs/web-fetch.md#entry-lock): the tool error, and the `<reason>`. */
export class EntryLockError extends WebFetchError {
  readonly dir: string;
  readonly reason: string;

  constructor(dir: string, reason: string) {
    // A call fails with it, and never serves a stale copy instead.
    super("input", `WebFetch: cannot lock the cache entry ${dir}: ${reason}`);
    this.name = "EntryLockError";
    this.dir = dir;
    this.reason = reason;
  }
}

/** A wait for the lock that ended before the lock was taken; `reason` names the holder. */
export class LockWaitEnded extends EntryLockError {
  constructor(dir: string, reason: string) {
    super(dir, reason);
    this.name = "LockWaitEnded";
  }
}

/** The record of this thread's holds (specs/web-fetch.md#entry-lock). */
interface ThreadHolds {
  readonly scope: AsyncLocalStorage<HoldScope>;
  readonly held: AsyncLocalStorage<ReadonlyMap<string, Hold>>;
  /** Per entry, the end of the last hold asked for in this thread. */
  readonly tails: Map<string, Promise<void>>;
}

/** Keeps the thread's record on `globalThis`, so every copy of this module in the thread shares it. */
const SHARED = Symbol.for("pi-dent-web-fetch.lock.v1");

function isThreadHolds(value: unknown): value is ThreadHolds {
  return (
    typeof value === "object" &&
    value !== null &&
    "scope" in value &&
    value.scope instanceof AsyncLocalStorage &&
    "held" in value &&
    value.held instanceof AsyncLocalStorage &&
    "tails" in value &&
    value.tails instanceof Map
  );
}

function threadHolds(): ThreadHolds {
  const found: unknown = Reflect.get(globalThis, SHARED);
  if (isThreadHolds(found)) return found;
  const fresh: ThreadHolds = {
    scope: new AsyncLocalStorage<HoldScope>(),
    held: new AsyncLocalStorage<ReadonlyMap<string, Hold>>(),
    tails: new Map(),
  };
  Reflect.set(globalThis, SHARED, fresh);
  return fresh;
}

/** Runs `work` with `scope` for every hold it takes (specs/web-fetch.md#entry-lock). */
export function withHolds<T>(scope: HoldScope, work: () => T): T {
  return threadHolds().scope.run(scope, work);
}

/**
 * Runs `work` holding the lock of the entry at `dir` (specs/web-fetch.md#entry-lock): after every
 * hold of it asked for before in this thread, and once `.lock` is taken. A hold asked for within a
 * hold of the same entry is part of it. The hold ends when `work` settles, or earlier when the
 * scope's `settled` fires; a lost hold fails with `EntryLockError`.
 */
export async function withEntryLock<T>(
  dir: string,
  work: () => Promise<T>,
  options: HoldOptions = {},
): Promise<T> {
  const key = resolve(dir);
  const shared = threadHolds();
  const held = shared.held.getStore();
  if (held?.has(key) === true) return work();
  const scope = shared.scope.getStore() ?? {};
  if (scope.settled?.aborted === true) throw new EntryLockError(key, LOCK_LOST);
  const signals = [options.signal, scope.settled].filter(
    (signal): signal is AbortSignal => signal !== undefined,
  );
  const waitEnd = signals.length === 0 ? undefined : AbortSignal.any(signals);

  // A hold that does not wait is not refused for a signal that already fired.
  const previous = shared.tails.get(key);
  let releaseTurn: () => void = () => {};
  const turn = new Promise<void>((settle) => {
    releaseTurn = settle;
  });
  const tail = (previous ?? Promise.resolve()).then(() => turn);
  shared.tails.set(key, tail);
  void tail.then(() => {
    if (shared.tails.get(key) === tail) shared.tails.delete(key);
  });

  let hold: Hold;
  try {
    if (previous !== undefined && !(await untilTurn(previous, waitEnd))) {
      throw await waitEnded(key);
    }
    hold = await takeHold(key, scope, options.read === true, waitEnd, releaseTurn);
  } catch (error) {
    releaseTurn();
    throw error;
  }
  const holds = new Map(held ?? []);
  holds.set(key, hold);
  let result: T;
  try {
    result = await shared.held.run(holds, work);
  } finally {
    await hold.end();
  }
  if (hold.lost) throw new EntryLockError(key, LOCK_LOST);
  return result;
}

/**
 * Checks, before a rename or a removal of a write, that `.lock` still holds this hold's record
 * byte for byte (specs/web-fetch.md#entry-lock); throws `EntryLockError` when the hold is lost, or
 * when the calling work holds no lock of the entry.
 */
export async function checkEntryLock(dir: string): Promise<void> {
  const key = resolve(dir);
  const hold = threadHolds().held.getStore()?.get(key);
  if (hold === undefined) throw new EntryLockError(key, "the write holds no lock of the entry");
  await hold.check();
}

/** Resolves `true` when `previous` ends, `false` when `signal` fires first. */
function untilTurn(previous: Promise<void>, signal: AbortSignal | undefined): Promise<boolean> {
  if (signal === undefined) return previous.then(() => true);
  if (signal.aborted) return Promise.resolve(false);
  return new Promise<boolean>((done) => {
    const onAbort = (): void => done(false);
    signal.addEventListener("abort", onAbort, { once: true });
    void previous.then(() => {
      signal.removeEventListener("abort", onAbort);
      done(true);
    });
  });
}

/** Waits `ms`, or until `signal` fires. */
function pause(ms: number, signal: AbortSignal | undefined): Promise<void> {
  if (signal?.aborted === true) return Promise.resolve();
  return new Promise<void>((done) => {
    const onAbort = (): void => {
      clearTimeout(timer);
      done();
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      done();
    }, ms);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

function errorCode(error: unknown): unknown {
  return typeof error === "object" && error !== null && "code" in error ? error.code : undefined;
}

function isHolderRecord(value: unknown): value is HolderRecord {
  return (
    typeof value === "object" &&
    value !== null &&
    "pid" in value &&
    Number.isInteger(value.pid) &&
    "thread" in value &&
    Number.isInteger(value.thread) &&
    "job" in value &&
    (value.job === null || typeof value.job === "string") &&
    "token" in value &&
    typeof value.token === "string" &&
    "takenAt" in value &&
    typeof value.takenAt === "string"
  );
}

/** The holder record `bytes` hold, undefined when they hold none. */
export function parseHolder(bytes: Uint8Array): HolderRecord | undefined {
  try {
    const value: unknown = JSON.parse(Buffer.from(bytes).toString("utf8"));
    return isHolderRecord(value) ? value : undefined;
  } catch {
    // Text that does not parse holds no record; the lease alone judges it.
    return undefined;
  }
}

/** The reason a wait for a held `.lock` ended (specs/web-fetch.md#entry-lock). */
export function heldReason(lockPath: string, bytes: Uint8Array | undefined): string {
  const holder = bytes === undefined ? undefined : parseHolder(bytes);
  return holder === undefined
    ? `the lock ${lockPath} is held`
    : `the lock ${lockPath} is held by process ${holder.pid}, thread ${holder.thread}, since ${holder.takenAt}`;
}

/** The error of a wait that ended: the holder of `.lock` as it stands now. */
async function waitEnded(dir: string): Promise<LockWaitEnded> {
  const lockPath = join(dir, ".lock");
  let bytes: Buffer | undefined;
  try {
    bytes = await readFile(lockPath);
  } catch {
    // The holder is unknown: the reason names the lock only.
    bytes = undefined;
  }
  return new LockWaitEnded(dir, heldReason(lockPath, bytes));
}

async function readOptional(path: string): Promise<Buffer | undefined> {
  try {
    return await readFile(path);
  } catch (error) {
    if (errorCode(error) === "ENOENT") return undefined;
    throw error;
  }
}

/**
 * A lease on `.lock` or `.lock.break` that this thread created (specs/web-fetch.md#entry-lock):
 * renewed every `refreshMs` while `.lock` holds its record byte for byte, lost when it does not or
 * a renewal fails.
 */
class Lease {
  readonly path: string;
  private readonly bytes: Buffer;
  private readonly refreshMs: number;
  private timer: ReturnType<typeof setTimeout> | undefined;
  private renewing: Promise<void> = Promise.resolve();
  private stopped = false;
  lost = false;

  constructor(path: string, bytes: Buffer, refreshMs: number) {
    this.path = path;
    this.bytes = bytes;
    this.refreshMs = refreshMs;
    this.schedule();
  }

  private schedule(): void {
    if (this.stopped || this.lost) return;
    this.timer = setTimeout(() => {
      this.timer = undefined;
      this.renewing = this.renew().then(() => this.schedule());
    }, this.refreshMs);
    // The timer alone keeps no process alive: the work holding the lease does.
    this.timer.unref();
  }

  private async renew(): Promise<void> {
    if (!(await this.verify())) return;
    try {
      const now = new Date();
      await utimes(this.path, now, now);
    } catch {
      // A failed renewal loses the hold, which fails the work holding it.
      this.lost = true;
    }
  }

  /** Whether the file still holds this lease's record byte for byte; the lease is lost when not. */
  async verify(): Promise<boolean> {
    if (this.lost) return false;
    try {
      const now = await readOptional(this.path);
      if (now === undefined || !now.equals(this.bytes)) this.lost = true;
    } catch {
      // A file that cannot be read cannot be shown to hold the record: the hold is lost.
      this.lost = true;
    }
    return !this.lost;
  }

  /**
   * Stops the renewals, then removes the file when it still holds the record. Returns the reason
   * the removal failed, if it did.
   */
  async release(): Promise<string | undefined> {
    this.stopped = true;
    clearTimeout(this.timer);
    this.timer = undefined;
    await this.renewing;
    try {
      const now = await readOptional(this.path);
      if (now === undefined || !now.equals(this.bytes)) {
        this.lost = true;
        return undefined;
      }
      await unlink(this.path);
      return undefined;
    } catch (error) {
      if (errorCode(error) === "ENOENT") return undefined;
      return errorMessage(error);
    }
  }
}

/** One hold of an entry's lock: its lease, absent for a read of a missing entry directory. */
class Hold {
  private readonly dir: string;
  private readonly lease: Lease | undefined;
  private readonly releaseTurn: () => void;
  private readonly notice: (text: string) => void;
  private readonly settled: AbortSignal | undefined;
  private readonly onSettled = (): void => void this.end();
  private ending: Promise<void> | undefined;

  constructor(dir: string, lease: Lease | undefined, releaseTurn: () => void, scope: HoldScope) {
    this.dir = dir;
    this.lease = lease;
    this.releaseTurn = releaseTurn;
    this.notice = scope.notice ?? ((text) => process.emitWarning(text));
    this.settled = scope.settled;
    if (this.settled?.aborted === true) void this.end();
    else this.settled?.addEventListener("abort", this.onSettled, { once: true });
  }

  /** Whether `.lock` was found not to hold this hold's record. */
  get lost(): boolean {
    return this.lease?.lost === true;
  }

  /** Fails when `.lock` does not hold this hold's record, a read that took no lock included. */
  async check(): Promise<void> {
    if (this.ending !== undefined) throw new EntryLockError(this.dir, LOCK_LOST);
    if (this.lease === undefined || !(await this.lease.verify())) {
      throw new EntryLockError(this.dir, LOCK_LOST);
    }
  }

  /** Ends the hold once: removes `.lock` when it holds this record, then grants the next hold. */
  end(): Promise<void> {
    this.ending ??= this.finish();
    return this.ending;
  }

  private async finish(): Promise<void> {
    this.settled?.removeEventListener("abort", this.onSettled);
    try {
      const failure = await this.lease?.release();
      if (failure !== undefined) {
        this.notice(`Cannot remove the lock ${this.lease?.path ?? ""}: ${failure}.`);
      }
    } finally {
      this.releaseTurn();
    }
  }
}

interface Taker {
  readonly dir: string;
  readonly identity: LockIdentity;
  readonly job: string | null;
  readonly refreshMs: number;
  readonly leaseMs: number;
  readonly signal: AbortSignal | undefined;
  readonly endedJob: string | undefined;
}

/** Takes `.lock` of the entry at `dir`, which it then holds, for one hold. */
async function takeHold(
  dir: string,
  scope: HoldScope,
  read: boolean,
  signal: AbortSignal | undefined,
  releaseTurn: () => void,
): Promise<Hold> {
  const taker: Taker = {
    dir,
    identity: scope.identity ?? { pid: process.pid, thread: threadId },
    job: scope.job ?? null,
    refreshMs: scope.limits?.lockRefresh ?? LOCK_LIMITS.lockRefresh,
    leaseMs: scope.limits?.lockLease ?? LOCK_LIMITS.lockLease,
    signal,
    endedJob: scope.endedJob,
  };
  const lease = await acquire(taker, read);
  return new Hold(dir, lease === "missing" ? undefined : lease, releaseTurn, scope);
}

function record(taker: Taker): Buffer {
  const holder: HolderRecord = {
    pid: taker.identity.pid,
    thread: taker.identity.thread,
    job: taker.job,
    token: randomUUID(),
    takenAt: new Date().toISOString(),
  };
  return Buffer.from(JSON.stringify(holder), "utf8");
}

/**
 * Creates `path` with exclusive create and writes `bytes` into it: `created`, `exists` when the
 * create was refused because `path` exists, `missing` when its directory does not. A record that
 * cannot be written fails, after the file created is removed.
 */
async function create(path: string, bytes: Buffer): Promise<"created" | "exists" | "missing"> {
  let handle: Awaited<ReturnType<typeof open>>;
  try {
    handle = await open(path, "wx");
  } catch (error) {
    const code = errorCode(error);
    if (code === "EEXIST") return "exists";
    if (code === "ENOENT") return "missing";
    throw error;
  }
  try {
    await handle.writeFile(bytes);
  } catch (error) {
    const reasons = [errorMessage(error)];
    await handle.close().catch((closing: unknown) => reasons.push(errorMessage(closing)));
    await unlink(path).catch((removing: unknown) =>
      reasons.push(`cannot remove ${path}: ${errorMessage(removing)}`),
    );
    throw new Error(reasons.join("; "));
  }
  await handle.close();
  return "created";
}

type Seen = { readonly bytes: Buffer; readonly dead: boolean } | "gone";

/**
 * The content of `path` and whether it is dead: its lease by this thread's clock, or its record of
 * the job that ended (specs/web-fetch.md#entry-lock); `gone` when absent.
 */
async function inspect(path: string, taker: Taker): Promise<Seen> {
  try {
    const bytes = await readFile(path);
    const info = await stat(path);
    const ended = taker.endedJob !== undefined && parseHolder(bytes)?.job === taker.endedJob;
    return { bytes, dead: ended || Date.now() - info.mtimeMs > taker.leaseMs };
  } catch (error) {
    if (errorCode(error) === "ENOENT") return "gone";
    throw error;
  }
}

/** Removes `path` when it still holds `bytes` byte for byte. */
async function removeIfUnchanged(path: string, bytes: Buffer): Promise<void> {
  const now = await readOptional(path);
  if (now === undefined || !now.equals(bytes)) return;
  try {
    await unlink(path);
  } catch (error) {
    if (errorCode(error) !== "ENOENT") throw error;
  }
}

/**
 * Takes `.lock` (specs/web-fetch.md#entry-lock): creates it, or while it is alive checks it again
 * every `POLL_MS` until the wait ends, or breaks it when dead. `missing` for a read whose entry
 * directory does not exist.
 */
async function acquire(taker: Taker, read: boolean): Promise<Lease | "missing"> {
  const lockPath = join(taker.dir, ".lock");
  try {
    for (;;) {
      const bytes = record(taker);
      const made = await create(lockPath, bytes);
      if (made === "created") return new Lease(lockPath, bytes, taker.refreshMs);
      if (made === "missing") {
        if (read) return "missing";
        throw new Error(`the entry directory ${taker.dir} does not exist`);
      }
      const seen = await inspect(lockPath, taker);
      if (seen === "gone") continue;
      if (!seen.dead) {
        if (taker.signal?.aborted === true) throw await waitEnded(taker.dir);
        await pause(POLL_MS, taker.signal);
        continue;
      }
      await breakDead(taker, lockPath, seen.bytes);
    }
  } catch (error) {
    if (error instanceof EntryLockError) throw error;
    throw new EntryLockError(taker.dir, errorMessage(error));
  }
}

/**
 * Breaks a `.lock` judged dead with `judged` (specs/web-fetch.md#entry-lock): takes `.lock.break`,
 * or waits while it is alive, or removes it when dead and unchanged; holding it, removes `.lock`
 * when it still holds `judged` and is still dead, then removes `.lock.break`.
 */
async function breakDead(taker: Taker, lockPath: string, judged: Buffer): Promise<void> {
  const breakPath = `${lockPath}.break`;
  const mine = record(taker);
  const made = await create(breakPath, mine);
  if (made === "missing") throw new Error(`the entry directory ${taker.dir} does not exist`);
  if (made === "exists") {
    const seen = await inspect(breakPath, taker);
    if (seen === "gone") return;
    if (seen.dead) await removeIfUnchanged(breakPath, seen.bytes);
    else if (taker.signal?.aborted === true) throw await waitEnded(taker.dir);
    else await pause(POLL_MS, taker.signal);
    return;
  }
  const lease = new Lease(breakPath, mine, taker.refreshMs);
  let failure: unknown;
  try {
    const again = await inspect(lockPath, taker);
    if (again !== "gone" && again.dead && again.bytes.equals(judged)) {
      await removeIfUnchanged(lockPath, judged);
    }
  } catch (error) {
    failure = error;
  }
  const left = await lease.release();
  if (failure !== undefined) throw failure;
  // `.lock.break` left behind dies by its lease; this hold fails rather than go on unreported.
  if (left !== undefined) throw new Error(`cannot remove ${breakPath}: ${left}`);
}

/** `inspect`, with synchronous calls. */
function inspectNow(path: string, taker: Taker): Seen {
  try {
    const bytes = readFileSync(path);
    const info = statSync(path);
    const ended = taker.endedJob !== undefined && parseHolder(bytes)?.job === taker.endedJob;
    return { bytes, dead: ended || Date.now() - info.mtimeMs > taker.leaseMs };
  } catch (error) {
    if (errorCode(error) === "ENOENT") return "gone";
    throw error;
  }
}

/** `removeIfUnchanged`, with synchronous calls. */
function removeIfUnchangedNow(path: string, bytes: Buffer): void {
  let now: Buffer;
  try {
    now = readFileSync(path);
  } catch (error) {
    if (errorCode(error) === "ENOENT") return;
    throw error;
  }
  if (!now.equals(bytes)) return;
  try {
    unlinkSync(path);
  } catch (error) {
    if (errorCode(error) !== "ENOENT") throw error;
  }
}

/** `create`, with synchronous calls. */
function createNow(path: string, bytes: Buffer): "created" | "exists" | "missing" {
  let fd: number;
  try {
    fd = openSync(path, "wx");
  } catch (error) {
    const code = errorCode(error);
    if (code === "EEXIST") return "exists";
    if (code === "ENOENT") return "missing";
    throw error;
  }
  try {
    writeFileSync(fd, bytes);
  } catch (error) {
    const reasons = [errorMessage(error)];
    try {
      closeSync(fd);
    } catch (closing) {
      reasons.push(errorMessage(closing));
    }
    try {
      unlinkSync(path);
    } catch (removing) {
      reasons.push(`cannot remove ${path}: ${errorMessage(removing)}`);
    }
    throw new Error(reasons.join("; "));
  }
  closeSync(fd);
  return "created";
}

/**
 * `breakDead` with no wait: `retry` once it broke `.lock`, or removed a `.lock.break` found gone or
 * dead; `busy` while another breaker's live `.lock.break` holds it off.
 */
function breakDeadNow(taker: Taker, lockPath: string, judged: Buffer): "retry" | "busy" {
  const breakPath = `${lockPath}.break`;
  const mine = record(taker);
  const made = createNow(breakPath, mine);
  if (made === "missing") throw new Error(`the entry directory ${taker.dir} does not exist`);
  if (made === "exists") {
    const seen = inspectNow(breakPath, taker);
    if (seen === "gone") return "retry";
    if (!seen.dead) return "busy";
    removeIfUnchangedNow(breakPath, seen.bytes);
    return "retry";
  }
  // Held for no turn of the event loop: no renewal is due.
  let failure: unknown;
  try {
    const again = inspectNow(lockPath, taker);
    if (again !== "gone" && again.dead && again.bytes.equals(judged)) {
      removeIfUnchangedNow(lockPath, judged);
    }
  } catch (error) {
    failure = error;
  }
  try {
    removeIfUnchangedNow(breakPath, mine);
  } catch (error) {
    // `.lock.break` left behind dies by its lease; the break fails rather than go on unreported.
    failure ??= new Error(`cannot remove ${breakPath}: ${errorMessage(error)}`);
  }
  if (failure !== undefined) throw failure;
  return "retry";
}

/** How many times the break with no wait goes on after a step that did not end it. */
const BREAK_NOW_STEPS = 4;

/**
 * The `onEnd` handler's first step (specs/web-fetch.md#reformat-task): breaks `.lock.break` and
 * then `.lock` of the entry at `dir` when its record has `job` as `job`, the job's worker having
 * exited (specs/web-fetch.md#entry-lock), with synchronous calls, before it returns: a job queued
 * behind it starts only after. Only while another breaker's live `.lock.break` holds it off does the
 * promise wait, at most twice `lockLease`; it fails with `EntryLockError`.
 */
export function breakJobLocks(
  dir: string,
  job: string,
  scope: Pick<HoldScope, "identity" | "limits"> = {},
): Promise<void> {
  const leaseMs = scope.limits?.lockLease ?? LOCK_LIMITS.lockLease;
  const taker: Taker = {
    dir: resolve(dir),
    identity: scope.identity ?? { pid: process.pid, thread: threadId },
    job: null,
    refreshMs: scope.limits?.lockRefresh ?? LOCK_LIMITS.lockRefresh,
    leaseMs,
    signal: undefined,
    endedJob: job,
  };
  const ofJob = (seen: Seen): seen is Exclude<Seen, "gone"> =>
    seen !== "gone" && parseHolder(seen.bytes)?.job === job;
  try {
    const breakPath = join(taker.dir, ".lock.break");
    const held = inspectNow(breakPath, taker);
    if (ofJob(held)) removeIfUnchangedNow(breakPath, held.bytes);
    const lockPath = join(taker.dir, ".lock");
    for (let step = 0; step < BREAK_NOW_STEPS; step += 1) {
      const seen = inspectNow(lockPath, taker);
      if (!ofJob(seen)) return Promise.resolve();
      if (breakDeadNow(taker, lockPath, seen.bytes) === "busy") break;
    }
  } catch (error) {
    return Promise.reject(
      error instanceof EntryLockError ? error : new EntryLockError(taker.dir, errorMessage(error)),
    );
  }
  // specs/web-fetch.md#entry-lock: the wait of the `onEnd` handler, twice `lockLease` from now.
  return breakJobLocksWaiting({ ...taker, signal: AbortSignal.timeout(2 * leaseMs) }, ofJob);
}

/** The rest of `breakJobLocks`, waiting for another breaker as `breakDead` does. */
async function breakJobLocksWaiting(
  taker: Taker,
  ofJob: (seen: Seen) => seen is Exclude<Seen, "gone">,
): Promise<void> {
  try {
    const breakPath = join(taker.dir, ".lock.break");
    const held = await inspect(breakPath, taker);
    if (ofJob(held)) await removeIfUnchanged(breakPath, held.bytes);
    const lockPath = join(taker.dir, ".lock");
    for (;;) {
      const seen = await inspect(lockPath, taker);
      if (!ofJob(seen)) return;
      await breakDead(taker, lockPath, seen.bytes);
    }
  } catch (error) {
    if (error instanceof EntryLockError) throw error;
    throw new EntryLockError(taker.dir, errorMessage(error));
  }
}
