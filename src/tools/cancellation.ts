/**
 * Cooperative cancellation for async streams.
 *
 * A provider stream can sit idle for a long time waiting for the first token
 * (or for the next token after a tool call). Checking a flag only when a chunk
 * arrives therefore makes an interrupt feel like a hang: the UI has already
 * said "stopped", but the turn is still parked on an `await`.
 *
 * `iterateUntilCancelled` races each `iterator.next()` against a short timer.
 * When the predicate flips, it stops consuming immediately and asks the source
 * iterator to return so generator `finally` blocks still run. The abandoned
 * `next()` promise is left to settle on its own and its rejection is swallowed.
 */

const TICK = Symbol("tick");

type Tick = typeof TICK;

/** How often an idle stream re-checks the cancellation predicate. */
const DEFAULT_POLL_MS = 40;

async function raceTick<T>(promise: Promise<T>, pollMs: number): Promise<T | Tick> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const tick = new Promise<Tick>((resolve) => {
    timer = setTimeout(() => resolve(TICK), pollMs);
  });
  try {
    return await Promise.race([promise, tick]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

/**
 * Yield values from `source` until it ends or `isCancelled()` returns true.
 *
 * The generator's return value is `true` when it stopped because of
 * cancellation and `false` when the source completed on its own, so a caller
 * can distinguish "the user interrupted" from "the model finished".
 *
 * Never throws for a cancelled source. A source error still propagates.
 */
export async function* iterateUntilCancelled<T>(
  source: AsyncIterable<T>,
  isCancelled: () => boolean,
  pollMs = DEFAULT_POLL_MS,
): AsyncGenerator<T, boolean, void> {
  const iterator = source[Symbol.asyncIterator]();
  let pending: Promise<IteratorResult<T>> | null = null;
  let finished = false;

  try {
    while (true) {
      if (isCancelled()) return true;

      pending ??= iterator.next();
      const raced = await raceTick(pending, pollMs);
      if (raced === TICK) continue;

      pending = null;
      if (raced.done) {
        finished = true;
        return false;
      }
      // The value and the interrupt can land together; prefer the interrupt so
      // no new token is shown after the user pressed stop.
      if (isCancelled()) return true;
      yield raced.value;
    }
  } finally {
    if (!finished) {
      if (pending) {
        // The request we walked away from will still settle; ignore its result
        // and any rejection so it cannot become an unhandled rejection.
        void pending.catch(() => {});
      }
      void iterator.return?.();
    }
  }
}
