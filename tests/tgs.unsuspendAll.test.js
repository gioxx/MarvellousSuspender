import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { tgs } from '../src/js/tgs.js';
import { gsTabSuspendManager } from '../src/js/gsTabSuspendManager.js';
import { gsUtils } from '../src/js/gsUtils.js';

// "Unsuspend all" while "Suspend all" is still running (#633). The browser is a list of live
// tabs, and every read hands out copies: what a read returned does not follow the tabs.
const WINDOW_ID = 1;
const pageUrl = (id) => `https://example.com/${id}`;
const suspendedUrl = (id) => chrome.runtime.getURL(`suspended.html#ttl=Example&pos=0&uri=${pageUrl(id)}`);

let live;
let queued;

const liveTab = (id) => live.find((tab) => tab.id === id);
const copies = () => structuredClone(live);
const matching = (query) => copies().filter((tab) => (!query.active || tab.active)
  && (query.windowId === undefined || tab.windowId === query.windowId));
const urls = () => live.map((tab) => tab.url);

// The queue's next job reaches the tab: a tab that is no longer queued is left alone.
function runQueuedSuspension(id) {
  if (queued.delete(id)) liveTab(id).url = suspendedUrl(id);
}

beforeEach(() => {
  live = [1, 2, 3, 4].map((id) => ({
    id, windowId: WINDOW_ID, index: id - 1, active: id === 1, status: 'complete',
    discarded: false, autoDiscardable: true, groupId: -1, url: pageUrl(id),
  }));
  queued = new Set([2, 3, 4]);
  vi.spyOn(gsUtils, 'log').mockImplementation(() => {});
  vi.spyOn(gsTabSuspendManager, 'unqueueTabForSuspension').mockImplementation((tab) => { queued.delete(tab.id); });
  chrome.windows.get = vi.fn((id, info, callback) => callback({ id, tabs: copies() }));
  chrome.windows.getLastFocused = vi.fn((info, callback) => callback({ id: WINDOW_ID }));
  chrome.tabs.query = vi.fn((query, callback) => callback(matching(query)));
  // Navigating a tab also drops the navigation it had under way.
  chrome.tabs.update = vi.fn(async (id, { url }) => {
    liveTab(id).url = url;
    delete liveTab(id).pendingUrl;
  });
  chrome.alarms.clear = vi.fn(async () => true);
  chrome.alarms.create = vi.fn(async () => undefined);
});

afterEach(() => {
  vi.restoreAllMocks();
  delete chrome.windows.get;
  delete chrome.windows.getLastFocused;
  delete chrome.tabs.query;
  delete chrome.tabs.update;
  delete chrome.alarms.clear;
  delete chrome.alarms.create;
});

// Resolves once the command has given every normal background tab its timer back, which it
// does last, and what is left of it has run.
async function finished(lastId) {
  await vi.waitFor(() => expect(chrome.alarms.create).toHaveBeenCalledWith(String(lastId), expect.anything()));
  await new Promise((resolve) => setTimeout(resolve, 20));
}

describe.each(['unsuspendAllTabs', 'unsuspendAllTabsInAllWindows'])('%s during a running suspend all (#633)', (command) => {
  it('stops the suspension of every tab before it works on the first one', async () => {
    // tab 2 is worked on first; the queue moves on to tab 4 meanwhile
    chrome.alarms.clear.mockImplementation(async (name) => { if (name === '2') runQueuedSuspension(4); });
    tgs[command]();
    await finished(3);
    expect(urls()).toEqual([1, 2, 3, 4].map(pageUrl));
  });

  it('wakes a tab that was suspended while the tabs were being read', async () => {
    // the first read of the whole window is answered with the tab as it was before
    const read = (answer) => { const before = answer(); runQueuedSuspension(3); return before; };
    chrome.windows.get.mockImplementation((id, info, callback) => callback({ id, tabs: read(copies) }));
    chrome.tabs.query.mockImplementation((query, callback) => callback(query.active ? matching(query) : read(() => matching(query))));
    tgs[command]();
    await finished(4);
    expect(urls()).toEqual([1, 2, 3, 4].map(pageUrl));
  });

  it('wakes a tab whose suspended page has not replaced its url yet', async () => {
    queued.delete(3);
    liveTab(3).pendingUrl = suspendedUrl(3);
    tgs[command]();
    await finished(4);
    expect(chrome.tabs.update).toHaveBeenCalledExactlyOnceWith(3, { url: pageUrl(3), autoDiscardable: false });
    expect(liveTab(3).pendingUrl).toBeUndefined();
  });

  it('leaves alone a tab the user suspends again while it is still at work', async () => {
    chrome.alarms.clear.mockImplementation(async (name) => {
      if (name !== '2') return;
      queued.add(3);
      queued.add(4);
      runQueuedSuspension(4);
    });
    tgs[command]();
    await finished(3);
    expect(queued.has(3)).toBe(true);
    expect(liveTab(4).url).toBe(suspendedUrl(4));
  });
});

describe('the tabs of another window', () => {
  // A second window, with a tab that is suspended and one that is about to be.
  beforeEach(() => {
    live.push(
      { ...liveTab(1), id: 5, windowId: 2, index: 0, active: false, url: suspendedUrl(5) },
      { ...liveTab(1), id: 6, windowId: 2, index: 1, active: false },
    );
    queued.add(6);
  });

  it('are left alone by unsuspendAllTabs', async () => {
    chrome.tabs.query.mockImplementation((query, callback) => callback(matching(query.currentWindow ? { ...query, windowId: WINDOW_ID } : query)));
    tgs.unsuspendAllTabs();
    await finished(4);
    expect(liveTab(5).url).toBe(suspendedUrl(5));
    expect(queued).toEqual(new Set([6]));
  });

  it('are woken and taken off the queue by unsuspendAllTabsInAllWindows', async () => {
    tgs.unsuspendAllTabsInAllWindows();
    await finished(6);
    expect(liveTab(5).url).toBe(pageUrl(5));
    expect(queued).toEqual(new Set());
  });
});
