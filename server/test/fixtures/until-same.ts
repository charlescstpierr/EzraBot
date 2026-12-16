import assert from 'node:assert/strict';
import { isDeepStrictEqual } from 'node:util';

/**
 * Reads again until `read()` equals `expected()` as JSON carries it, at most 50 times 10 ms, and returns that read. A read
 * that crossed a change is asked again; a field lost stays lost and fails with `what`. `expected` is the very function that
 * `/api/view` calls, so this check guards the HTTP layer only: the compiler guards the source.
 */
export async function untilSame<T>(read: () => Promise<T>, expected: () => unknown, what: string): Promise<T> {
  const reference = () => JSON.parse(JSON.stringify(expected())) as unknown;
  let value = await read();
  for (let i = 1; i < 50 && !isDeepStrictEqual(value, reference()); i += 1) {
    await new Promise(resolve => setTimeout(resolve, 10));
    value = await read();
  }
  assert.deepEqual(value, reference(), what);
  return value;
}
