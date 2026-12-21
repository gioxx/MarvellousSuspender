import { describe, expect, it, vi } from 'vitest';
import { createAsyncLock } from '../src/js/gsAsyncLock.js';

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

async function drain() {
  for (let i = 0; i < 50; i++) {
    await Promise.resolve();
  }
}

describe('createAsyncLock (#568)', () => {
  it('runs the next turn after one that rejects, without passing it the failure', async () => {
    const withLock = createAsyncLock();
    const holder = deferred();
    const first = withLock(() => holder.promise);
    const second = vi.fn(async () => 'second result');
    const next = withLock(second);

    // the second turn waits for the first to settle
    await drain();
    expect(second).not.toHaveBeenCalled();

    holder.reject(new Error('first turn failed'));
    await expect(first).rejects.toThrow('first turn failed');
    await expect(next).resolves.toBe('second result');
    expect(second).toHaveBeenCalledTimes(1);
    // the turn starts clean: an earlier holder's error is not its input
    expect(second.mock.calls[0][0]).toBeUndefined();
  });

  it('runs the next turn after one that throws synchronously', async () => {
    const withLock = createAsyncLock();
    const first = withLock(() => { throw new Error('thrown'); });
    await expect(first).rejects.toThrow('thrown');
    await expect(withLock(() => 'still runs')).resolves.toBe('still runs');
  });
});
