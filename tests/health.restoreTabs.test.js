import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { gsChrome } from '../src/js/gsChrome.js';
import { gsUtils } from '../src/js/gsUtils.js';
import { tgs } from '../src/js/tgs.js';
import { gsTabSuspendManager } from '../src/js/gsTabSuspendManager.js';

// Tab Health's restore re-reads the tabs around the user. Tabs can be closed or woken up
// while it runs; neither may leave it waiting forever or reload a tab that is in use.

let restoreTabs;

beforeAll(async () => {
  globalThis.window = globalThis;
  globalThis.document = {
    getElementById: () => null,
    createElement: () => ({
      style: {},
      append() {},
      replaceChildren() {},
      className: '',
      textContent: '',
      innerHTML: '',
    }),
    querySelector: () => null,
  };
  vi.spyOn(gsUtils, 'documentReadyAndLocalisedAsPromised').mockReturnValue(new Promise(() => {}));
  ({ health: { restoreTabs } } = await import('../src/js/health.js'));
});

beforeEach(() => {
  vi.useFakeTimers();
  vi.spyOn(gsUtils, 'log').mockImplementation(() => {});
  vi.spyOn(gsUtils, 'warning').mockImplementation(() => {});
  vi.spyOn(gsUtils, 'setLocalisedContent').mockImplementation(() => {});
  vi.spyOn(gsUtils, 'getMessage').mockReturnValue('message');
  vi.spyOn(tgs, 'unsuspendTab').mockResolvedValue();
  vi.spyOn(gsTabSuspendManager, 'queueTabForSuspensionAsPromise').mockResolvedValue();
  vi.spyOn(gsTabSuspendManager, 'unqueueTabForSuspension').mockImplementation(() => {});
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  delete chrome.tabs.reload;
});

const suspendedUrl = (name) => `chrome-extension://abcdefghijklmnopabcdefghijklmnop/suspended.html#uri=https%3A%2F%2F${name}.example`;

async function advanceRestore() {
  await vi.advanceTimersByTimeAsync(2000);
  await vi.advanceTimersByTimeAsync(0);
  await vi.advanceTimersByTimeAsync(3000);
  await vi.advanceTimersByTimeAsync(0);
  await vi.advanceTimersByTimeAsync(50);
}

describe('the Tab Health restore with tabs the user changes meanwhile (#630)', () => {
  it('ends when a reopened tab is closed before its delayed reload', async () => {
    const host = { id: 7, url: suspendedUrl('a') };
    chrome.tabs.reload = vi.fn().mockRejectedValue(new Error('No tab with id: 7'));
    vi.spyOn(gsChrome, 'tabsReload').mockResolvedValue(false);

    let finished = false;
    const restore = restoreTabs([host], []);
    restore.then(() => { finished = true; });

    await advanceRestore();

    expect(finished).toBe(true);
    expect(gsChrome.tabsReload).toHaveBeenCalledWith(7);
    await expect(restore).resolves.toBeUndefined();
  });

  it('leaves suspended tabs that are gone or woken up alone', async () => {
    const still = { id: 11, url: suspendedUrl('still') };
    const woken = { id: 12, url: suspendedUrl('woken') };
    const gone  = { id: 13, url: suspendedUrl('gone') };
    const liveStill = { ...still };
    vi.spyOn(gsChrome, 'tabsGet').mockImplementation(async (id) => {
      if (id === 11) return liveStill;
      if (id === 12) return { ...woken, url: 'https://woken.example' };
      return null;
    });
    const resuspend = vi.spyOn(gsUtils, 'resuspendSuspendedTab').mockResolvedValue(true);

    let finished = false;
    const restore = restoreTabs([], [still, woken, gone]);
    restore.then(() => { finished = true; });

    await advanceRestore();

    expect(finished).toBe(true);
    expect(gsChrome.tabsGet.mock.calls.map(([id]) => id)).toEqual([11, 12, 13]);
    expect(resuspend).toHaveBeenCalledTimes(1);
    expect(resuspend).toHaveBeenCalledWith(liveStill);
    await expect(restore).resolves.toBeUndefined();
  });
});