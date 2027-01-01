/**
 * Wraps an object so that its async methods run one at a time, in call order.
 *
 * Every store operation is a read-modify-write over a few keys. Inside a Durable Object the
 * runtime already keeps those from interleaving; this makes the same guarantee hold anywhere the
 * store runs (tests, another host), instead of relying on the platform for correctness.
 * Calls a method makes on `this` go straight to the target, so nested calls do not deadlock.
 */
export function serialized<T extends object>(target: T): T {
  let tail: Promise<unknown> = Promise.resolve();
  return new Proxy(target, {
    get(obj, prop) {
      const value = Reflect.get(obj, prop, obj) as unknown;
      if (typeof value !== 'function') return value;
      return (...args: unknown[]) => {
        const run = tail.then(() => (value as (...a: unknown[]) => unknown).apply(obj, args));
        tail = run.catch(() => undefined);
        return run;
      };
    },
  });
}
