/**
 * Timers for delays of any length (specs/web-fetch.md#timeout-and-cap): a delay above the longest
 * one `setTimeout` takes is armed in steps, each re-armed until the real time is reached.
 */

/** The longest delay `setTimeout` honours; a longer one fires at once. */
export const MAX_TIMER_MS = 2_147_483_647;

/**
 * Calls `fire` once `ms` have passed (specs/web-fetch.md#timeout-and-cap), however long that is.
 * Returns a function that cancels the timer.
 */
export function stepTimer(ms: number, fire: () => void): () => void {
  const due = Date.now() + Math.max(0, ms);
  let handle: ReturnType<typeof setTimeout> | undefined;
  let cancelled = false;
  const step = (): void => {
    handle = undefined;
    if (cancelled) return;
    const left = due - Date.now();
    if (left <= 0) {
      fire();
      return;
    }
    handle = setTimeout(step, Math.min(MAX_TIMER_MS, left));
  };
  step();
  return () => {
    cancelled = true;
    clearTimeout(handle);
  };
}
