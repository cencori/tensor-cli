import { describe, expect, test } from "bun:test";
import { iterateUntilCancelled } from "./cancellation";

async function collect<T>(gen: AsyncGenerator<T, boolean, void>) {
  const values: T[] = [];
  let step = await gen.next();
  while (!step.done) {
    values.push(step.value);
    step = await gen.next();
  }
  return { values, cancelled: step.value };
}

describe("iterateUntilCancelled", () => {
  test("passes every value through and reports normal completion", async () => {
    async function* source() {
      yield 1;
      yield 2;
      yield 3;
    }

    const out = await collect(iterateUntilCancelled(source(), () => false, 5));

    expect(out.values).toEqual([1, 2, 3]);
    expect(out.cancelled).toBe(false);
  });

  test("stops while the source is idle instead of waiting for the next value", async () => {
    async function* source() {
      yield "first";
      // A provider that has not sent its next token yet.
      await new Promise(() => {});
    }

    let cancelled = false;
    const gen = iterateUntilCancelled(source(), () => cancelled, 5);

    const first = await gen.next();
    expect(first).toEqual({ done: false, value: "first" });

    const pending = gen.next();
    setTimeout(() => {
      cancelled = true;
    }, 20);

    const started = performance.now();
    const step = await pending;

    expect(step.done).toBe(true);
    expect(step.value).toBe(true);
    expect(performance.now() - started).toBeLessThan(200);
  });

  test("does not pull a value when already cancelled", async () => {
    let pulled = false;
    async function* source() {
      pulled = true;
      yield 1;
    }

    const out = await collect(iterateUntilCancelled(source(), () => true, 5));

    expect(out.values).toEqual([]);
    expect(out.cancelled).toBe(true);
    expect(pulled).toBe(false);
  });

  test("propagates a source error", async () => {
    async function* source(): AsyncGenerator<number> {
      yield 1;
      throw new Error("boom");
    }

    const gen = iterateUntilCancelled(source(), () => false, 5);
    await expect(gen.next()).resolves.toEqual({ done: false, value: 1 });
    await expect(gen.next()).rejects.toThrow("boom");
  });
});
