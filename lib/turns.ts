/**
 * One turn per key, released when its work ends (specs/web-fetch.md#writing): the reads and writes
 * of one entry take turns within one instance, and a turn taken again in the same work joins it.
 */

import { AsyncLocalStorage } from "node:async_hooks";
import { resolve } from "node:path";

export interface Turns {
  /** Runs `work` inside a turn of `key`, after every turn of it taken before. */
  run<T>(key: string, work: () => Promise<T>): Promise<T>;
}

/**
 * A fresh set of turns: one turn of a key at a time, the next starting when the one before ends.
 * A `run` for a key the calling work already holds is part of that turn, so a read and a write
 * that belong to one turn do not deadlock.
 */
export function createTurns(): Turns {
  const tails = new Map<string, Promise<void>>();
  const holding = new AsyncLocalStorage<ReadonlySet<string>>();

  return {
    run<T>(rawKey: string, work: () => Promise<T>): Promise<T> {
      const key = resolve(rawKey);
      const held = holding.getStore();
      if (held?.has(key) === true) return work();
      const previous = tails.get(key) ?? Promise.resolve();
      let release: () => void = () => {};
      const turn = new Promise<void>((settle) => {
        release = settle;
      });
      const tail = previous.then(() => turn);
      tails.set(key, tail);
      return previous.then(async () => {
        const keys = new Set<string>(held === undefined ? [] : held);
        keys.add(key);
        try {
          return await holding.run(keys, work);
        } finally {
          release();
          if (tails.get(key) === tail) tails.delete(key);
        }
      });
    },
  };
}
