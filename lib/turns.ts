/**
 * One turn per key, released when its work ends (specs/web-fetch.md#writing): the reads and writes
 * of one entry take turns within the process, whichever extension instance makes them, and a turn
 * taken again in the same work joins it.
 */

import { AsyncLocalStorage } from "node:async_hooks";
import { resolve } from "node:path";

/** Keeps the process's turns on `globalThis`, so every copy of this module shares them. */
const SHARED = Symbol.for("pi-dent-web-fetch.turns");

export interface Turns {
  /** Runs `work` inside a turn of `key`, after every turn of it taken before. */
  run<T>(key: string, work: () => Promise<T>): Promise<T>;
}

interface Shared {
  readonly scope: AsyncLocalStorage<AbortSignal>;
  readonly turns: Turns;
}

function isShared(value: unknown): value is Shared {
  return (
    typeof value === "object" &&
    value !== null &&
    "scope" in value &&
    value.scope instanceof AsyncLocalStorage &&
    "turns" in value &&
    typeof value.turns === "object" &&
    value.turns !== null
  );
}

function sharedState(): Shared {
  const held: unknown = Reflect.get(globalThis, SHARED);
  if (isShared(held)) return held;
  const scope = new AsyncLocalStorage<AbortSignal>();
  const fresh: Shared = { scope, turns: makeTurns(scope) };
  Reflect.set(globalThis, SHARED, fresh);
  return fresh;
}

/**
 * Runs `work` so that every turn it takes ends, at the latest, when `settled` fires: when the call
 * holding it settles, whatever its work does then (specs/web-fetch.md#writing).
 */
export function boundTurns<T>(settled: AbortSignal, work: () => T): T {
  return sharedState().scope.run(settled, work);
}

/**
 * The turns of the process (specs/web-fetch.md#writing): every call returns the same registry, so
 * one entry takes one turn at a time whichever instance asks.
 */
export function createTurns(): Turns {
  return sharedState().turns;
}

/**
 * A set of turns: one turn of a key at a time, the next starting when the one before ends. A `run`
 * for a key the calling work already holds is part of that turn, so a read and a write that belong
 * to one turn do not deadlock.
 */
function makeTurns(callScope: AsyncLocalStorage<AbortSignal>): Turns {
  const tails = new Map<string, Promise<void>>();
  const holding = new AsyncLocalStorage<ReadonlySet<string>>();

  return {
    run<T>(rawKey: string, work: () => Promise<T>): Promise<T> {
      const key = resolve(rawKey);
      const held = holding.getStore();
      const settled = callScope.getStore();
      if (held?.has(key) === true) return work();
      const previous = tails.get(key) ?? Promise.resolve();
      let release: () => void = () => {};
      const turn = new Promise<void>((settle) => {
        release = settle;
      });
      const tail = previous.then(() => turn);
      tails.set(key, tail);
      const onSettled = (): void => release();
      return previous.then(async () => {
        const keys = new Set<string>(held === undefined ? [] : held);
        keys.add(key);
        if (settled?.aborted === true) release();
        else settled?.addEventListener("abort", onSettled, { once: true });
        try {
          return await holding.run(keys, work);
        } finally {
          settled?.removeEventListener("abort", onSettled);
          release();
          if (tails.get(key) === tail) tails.delete(key);
        }
      });
    },
  };
}
