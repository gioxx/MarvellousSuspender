import { describe, it, expect } from 'vitest';
import { historyItems } from '../src/js/historyItems.js';

// The pure parts of the view the Session Manager puts back after a redraw (#580).

describe('tabRowKey', () => {
  it('names a tab row by session, window and tab', () => {
    expect(historyItems.tabRowKey('abc', 7, 42)).toBe('abc|7|42');
  });

  it('tells apart the same tab id in two windows of one session', () => {
    expect(historyItems.tabRowKey('abc', 1, 3)).not.toBe(historyItems.tabRowKey('abc', 2, 3));
  });
});

describe('pickScrollAnchor', () => {
  it('takes the first element that reaches below the top of the viewport', () => {
    const anchor = historyItems.pickScrollAnchor([
      { key: 'a', top: -300, bottom: -280 },
      { key: 'b', top: -12, bottom: 8 },
      { key: 'c', top: 8, bottom: 28 },
    ]);
    expect(anchor).toEqual({ key: 'b', offset: -12 });
  });

  it('skips an element that ends exactly at the top, and a hidden one', () => {
    const anchor = historyItems.pickScrollAnchor([
      { key: 'a', top: -20, bottom: 0 },
      { key: 'hidden', top: 0, bottom: 0 },
      { key: 'c', top: 40, bottom: 60 },
    ]);
    expect(anchor).toEqual({ key: 'c', offset: 40 });
  });

  it('has no anchor when nothing is at or below the top', () => {
    expect(historyItems.pickScrollAnchor([{ key: 'a', top: -40, bottom: -20 }])).toBeNull();
    expect(historyItems.pickScrollAnchor([])).toBeNull();
  });
});

describe('anchoredScrollTop', () => {
  it('scrolls by how far the anchor moved from where it was', () => {
    // the anchor was 30px under the top; it is now 130px under it, 100px lower
    expect(historyItems.anchoredScrollTop(500, 130, 30)).toBe(600);
    // it is now 70px above the top
    expect(historyItems.anchoredScrollTop(500, -40, 30)).toBe(430);
  });
});

describe('singleFlight', () => {
  function deferred() {
    let resolve, reject;
    const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
    return { promise, resolve, reject };
  }

  it('runs once more after the current run, however many asks came during it', async () => {
    const runs = [];
    let active = 0;
    let maxActive = 0;
    const task = async () => {
      const gate = deferred();
      runs.push(gate);
      active++;
      maxActive = Math.max(maxActive, active);
      await gate.promise;
      active--;
    };
    const run = historyItems.singleFlight(task);

    const first = run();
    const second = run();
    const third = run();
    expect(runs).toHaveLength(1);

    runs[0].resolve();
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(runs).toHaveLength(2);

    runs[1].resolve();
    await Promise.all([first, second, third]);
    expect(runs).toHaveLength(2);
    expect(maxActive).toBe(1);
  });

  it('starts a fresh run after the previous one has settled', async () => {
    let count = 0;
    const run = historyItems.singleFlight(async () => { count++; });
    await run();
    await run();
    expect(count).toBe(2);
  });

  it('still runs the asked-for run after a failed one, and settles with its outcome', async () => {
    const gates = [];
    const run = historyItems.singleFlight(() => {
      const gate = deferred();
      gates.push(gate);
      return gate.promise;
    });

    const first = run();
    const second = run();
    gates[0].reject(new Error('boom'));
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(gates).toHaveLength(2);
    gates[1].resolve();
    await expect(first).resolves.toBeUndefined();
    await expect(second).resolves.toBeUndefined();
  });

  it('rejects when the last run fails, and is usable again afterwards', async () => {
    let fail = true;
    const run = historyItems.singleFlight(async () => {
      if (fail) throw new Error('boom');
    });
    await expect(run()).rejects.toThrow('boom');
    fail = false;
    await expect(run()).resolves.toBeUndefined();
  });
});
