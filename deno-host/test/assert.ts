// The few assertions the host library's tests need, so they run with no remote import (--no-remote).

export class AssertionError extends Error {}

export function assertEquals(actual: unknown, expected: unknown, msg?: string): void {
  const a = Deno.inspect(actual, { depth: 10, iterableLimit: 2_000_000 });
  const e = Deno.inspect(expected, { depth: 10, iterableLimit: 2_000_000 });
  if (a !== e) throw new AssertionError(msg ?? `expected ${e.slice(0, 2000)}\nactual   ${a.slice(0, 2000)}`);
}

export async function assertRejects(
  fn: () => Promise<unknown>,
  type?: new (...args: never[]) => Error,
  includes?: string,
): Promise<Error> {
  try {
    await fn();
  } catch (e) {
    if (type && !(e instanceof type)) throw new AssertionError(`expected a ${type.name}, got ${e}`);
    if (includes && !(e instanceof Error && e.message.includes(includes))) {
      throw new AssertionError(`expected a message with "${includes}", got ${e}`);
    }
    return e as Error;
  }
  throw new AssertionError("expected a rejection");
}
