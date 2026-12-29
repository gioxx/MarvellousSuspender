import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { createChromeStub } from './setup/chrome-stub.js';
import {
  NORMAL_URL, QUEUE_CHECK_INTERVAL, JOB_TIMEOUT, CANCELLED,
  makeTab, suspendedUrlOf, installFakeTimers, installSuspensionFakes, flush, track, deferred, advance, setOptions, queueAndRun, withLastError,
} from './setup/suspend-manager-harness.js';

// Characterisation of the suspension flow of gsTabSuspendManager with screen capture off:
// the private performSuspension() and handleSuspensionException() are run for real, inside
// the real queue, through queueTabForSuspensionAsPromise() after initAsPromised(). A case
// whose name ends in "(defect: see comment)" or "(oddity: see comment)" is expected to
// change when the behaviour it describes is fixed.
//
// What is faked: the chrome.* calls the flow makes (installed on the fresh stub by
// installSuspensionFakes(), see setup/suspend-manager-harness.js), and the gsIndexedDb
// methods, which are spied on. There is no IndexedDB.
//
// handleSuspensionException() is private. It is observed through a wrapper: gsTabQueue.init
// is replaced by an implementation that hands the real init the same properties, with the
// exception function wrapped in a pass-through vi.fn.
//
// The function the YouTube path injects into the page is run by one case only, against a
// stubbed `document`. That says what the function computes, not that it finds the player
// of a real YouTube page: that belongs to the end-to-end suite.

const YOUTUBE_URL = 'https://www.youtube.com/watch?v=abc123';
const START_TIME = new Date('2026-01-01T00:00:00.000Z');
const REQUEUE_DELAY = 3000;

let originalChrome;
let gsStorage;
let gsUtils;
let gsIndexedDb;
let gsTabDiscardManager;
let tgs;
let manager;
let exceptionSpy;

const suspend = (tab, forceLevel) => queueAndRun(manager, tab, forceLevel);

// The callback is the last argument, whether gsMessages passes options or not.
function contentScriptAnswers(tabInfo) {
  chrome.tabs.sendMessage.mockImplementation((...args) => args.at(-1)(tabInfo));
}

function contentScriptFails(message) {
  chrome.tabs.sendMessage.mockImplementation((...args) => {
    withLastError(message, () => args.at(-1)(undefined));
  });
}

function tabsGetGives(...tabs) {
  for (const tab of tabs) {
    chrome.tabs.get.mockImplementationOnce((tabId, callback) => callback(tab));
  }
}

beforeEach(async () => {
  originalChrome = globalThis.chrome;
  installFakeTimers();
  vi.setSystemTime(START_TIME);
  vi.resetModules();
  globalThis.chrome = createChromeStub();
  installSuspensionFakes();

  ({ gsStorage } = await import('../src/js/gsStorage.js'));
  ({ gsUtils } = await import('../src/js/gsUtils.js'));
  ({ gsIndexedDb } = await import('../src/js/gsIndexedDb.js'));
  ({ gsTabDiscardManager } = await import('../src/js/gsTabDiscardManager.js'));
  ({ tgs } = await import('../src/js/tgs.js'));
  const { gsTabQueue } = await import('../src/js/gsTabQueue.js');
  const { gsTabCheckManager } = await import('../src/js/gsTabCheckManager.js');
  ({ gsTabSuspendManager: manager } = await import('../src/js/gsTabSuspendManager.js'));

  const realInit = gsTabQueue.init;
  vi.spyOn(gsTabQueue, 'init').mockImplementation((queueId, queueProps) => {
    exceptionSpy = vi.fn(queueProps.exceptionFn);
    return realInit(queueId, { ...queueProps, exceptionFn: exceptionSpy });
  });
  vi.spyOn(gsIndexedDb, 'addSuspendedTabInfo').mockResolvedValue(undefined);
  vi.spyOn(gsIndexedDb, 'fetchTabInfo').mockResolvedValue(null);
  vi.spyOn(gsIndexedDb, 'addPreviewImage').mockResolvedValue(undefined);
  vi.spyOn(gsTabCheckManager, 'unqueueTabCheck').mockImplementation(() => {});
  vi.spyOn(gsTabDiscardManager, 'queueTabForDiscard').mockImplementation(() => {});
  vi.spyOn(tgs, 'isCurrentFocusedTab').mockResolvedValue(false);
  vi.spyOn(tgs, 'isCharging').mockResolvedValue(undefined);
  // The real one waits up to 3 seconds for a cache that nothing seeds here.
  vi.spyOn(tgs, 'getLastTabGroupKey').mockResolvedValue(null);

  await manager.initAsPromised();
});

afterEach(() => {
  vi.clearAllTimers();
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  globalThis.chrome = originalChrome;
});

describe('suspension flow with screen capture off', () => {
  it('asks the content script, saves the tab info, navigates to the suspended url and resolves true', async () => {
    const tab = makeTab();
    const outcome = await suspend(tab, 1);

    expect(chrome.tabs.sendMessage).toHaveBeenCalledTimes(1);
    expect(chrome.tabs.sendMessage).toHaveBeenCalledWith(5, { action: 'requestInfo', tabId: 5 }, { frameId: 0 }, expect.any(Function));
    expect(gsIndexedDb.addSuspendedTabInfo).toHaveBeenCalledTimes(1);
    expect(gsIndexedDb.addSuspendedTabInfo).toHaveBeenCalledWith({
      date: new Date(START_TIME.getTime() + QUEUE_CHECK_INTERVAL),
      title: 'Example',
      url: NORMAL_URL,
      favIconUrl: 'https://example.com/favicon.ico',
      pinned: false,
      index: 3,
      windowId: 1,
    });
    expect(chrome.tabs.update).toHaveBeenCalledTimes(1);
    expect(chrome.tabs.update).toHaveBeenCalledWith(5, { url: suspendedUrlOf(NORMAL_URL, 'Example', '0') }, expect.any(Function));
    expect(gsIndexedDb.addSuspendedTabInfo.mock.invocationCallOrder[0]).toBeLessThan(chrome.tabs.update.mock.invocationCallOrder[0]);
    expect(outcome).toEqual({ state: 'resolved', value: true });
    expect(manager.getQueuedTabDetails(tab)).toBeUndefined();

    // Nothing of what only the other branches do.
    expect(chrome.tabs.get).not.toHaveBeenCalled();
    expect(gsIndexedDb.fetchTabInfo).not.toHaveBeenCalled();
    expect(gsIndexedDb.addPreviewImage).not.toHaveBeenCalled();
    expect(chrome.scripting.executeScript).not.toHaveBeenCalled();
    expect(exceptionSpy).not.toHaveBeenCalled();
  });

  it('puts the scroll position and the encoded title in the suspended url', async () => {
    contentScriptAnswers({ status: 'normal', scrollPos: '340' });
    const outcome = await suspend(makeTab({ title: 'Two words & more' }), 1);
    expect(chrome.tabs.update).toHaveBeenCalledWith(
      5,
      { url: suspendedUrlOf(NORMAL_URL, 'Two%20words%20%26%20more', '340') },
      expect.any(Function),
    );
    expect(outcome).toEqual({ state: 'resolved', value: true });
  });

  // Columns: what the content script does, how to arrange it, whether a warning is logged.
  it.each([
    ['fails with lastError', () => contentScriptFails('Could not establish connection. Receiving end does not exist.'), true],
    ['answers nothing', () => contentScriptAnswers(undefined), false],
  ])('assumes status unknown and scroll position 0 when the content script %s, and suspends at level 2', async (label, arrange, warns) => {
    arrange();
    const warning = vi.spyOn(gsUtils, 'warning');
    const outcome = await suspend(makeTab(), 2);
    expect(chrome.tabs.update).toHaveBeenCalledWith(5, { url: suspendedUrlOf(NORMAL_URL, 'Example', '0') }, expect.any(Function));
    expect(gsIndexedDb.addSuspendedTabInfo).toHaveBeenCalledTimes(1);
    expect(outcome).toEqual({ state: 'resolved', value: true });
    const warned = warning.mock.calls.some((call) => call[2] === 'Failed to get content script info');
    expect(warned).toBe(warns);
  });

  // gsMessages retries without the frame option when the first call throws.
  it('asks the content script again without options when chrome.tabs.sendMessage throws', async () => {
    chrome.tabs.sendMessage.mockImplementationOnce(() => { throw new Error('Invalid arguments'); });
    chrome.tabs.sendMessage.mockImplementationOnce((tabId, message, callback) => callback({ status: 'normal', scrollPos: '12' }));
    const outcome = await suspend(makeTab(), 1);
    expect(chrome.tabs.sendMessage).toHaveBeenCalledTimes(2);
    expect(chrome.tabs.sendMessage.mock.calls[1]).toHaveLength(3);
    expect(chrome.tabs.update).toHaveBeenCalledWith(5, { url: suspendedUrlOf(NORMAL_URL, 'Example', '12') }, expect.any(Function));
    expect(outcome).toEqual({ state: 'resolved', value: true });
  });
});

// At level 2. What level 3 adds (offline, charging, suspend time) is decided before the job
// is queued and is pinned with checkTabEligibilityForSuspension(), in the eligibility file.
describe('suspension flow and the status the content script reports', () => {
  it.each([
    ['tempWhitelist', 2],
    ['formInput', 2],
  ])('stops on %s at level %i: resolves false, nothing saved, no navigation', async (status, forceLevel) => {
    contentScriptAnswers({ status, scrollPos: '0' });
    const tab = makeTab();
    const outcome = await suspend(tab, forceLevel);
    expect(chrome.tabs.sendMessage).toHaveBeenCalledTimes(1);
    expect(outcome).toEqual({ state: 'resolved', value: false });
    expect(gsIndexedDb.addSuspendedTabInfo).not.toHaveBeenCalled();
    expect(chrome.tabs.update).not.toHaveBeenCalled();
    expect(manager.getQueuedTabDetails(tab)).toBeUndefined();
  });

  it.each([
    ['tempWhitelist'],
    ['formInput'],
  ])('does not stop on %s at level 1', async (status) => {
    contentScriptAnswers({ status, scrollPos: '0' });
    const outcome = await suspend(makeTab(), 1);
    expect(outcome).toEqual({ state: 'resolved', value: true });
    expect(chrome.tabs.update).toHaveBeenCalledTimes(1);
  });

  it('suspends on formInput at level 2 when the url is on the always suspend list', async () => {
    await setOptions(gsStorage, { ALWAYS_SUSPEND_LIST: 'example.com' });
    contentScriptAnswers({ status: 'formInput', scrollPos: '0' });
    const outcome = await suspend(makeTab(), 2);
    expect(outcome).toEqual({ state: 'resolved', value: true });
    expect(chrome.tabs.update).toHaveBeenCalledTimes(1);
  });

  it('still stops on tempWhitelist at level 2 when the url is on the always suspend list', async () => {
    await setOptions(gsStorage, { ALWAYS_SUSPEND_LIST: 'example.com' });
    contentScriptAnswers({ status: 'tempWhitelist', scrollPos: '0' });
    const outcome = await suspend(makeTab(), 2);
    expect(outcome).toEqual({ state: 'resolved', value: false });
    expect(chrome.tabs.update).not.toHaveBeenCalled();
  });

  it.each([
    ['normal'],
    ['unknown'],
    ['audible'],
    ['a status that does not exist'],
  ])('does not stop on %s at level 2', async (status) => {
    contentScriptAnswers({ status, scrollPos: '0' });
    const outcome = await suspend(makeTab(), 2);
    expect(outcome).toEqual({ state: 'resolved', value: true });
  });
});

describe('suspension flow for a tab that is loading', () => {
  it('suspends at once from the current tab when an explicit request has no saved info', async () => {
    const tab = makeTab({ status: 'loading', title: 'Loading title' });
    const outcome = await suspend(tab, 1);
    expect(gsIndexedDb.fetchTabInfo).toHaveBeenCalledWith(NORMAL_URL);
    expect(gsIndexedDb.addSuspendedTabInfo).toHaveBeenCalledWith({
      date: new Date(START_TIME.getTime() + QUEUE_CHECK_INTERVAL),
      title: 'Loading title',
      url: NORMAL_URL,
      favIconUrl: 'https://example.com/favicon.ico',
      pinned: false,
      index: 3,
      windowId: 1,
    });
    expect(chrome.tabs.update).toHaveBeenCalledTimes(1);
    expect(chrome.tabs.update).toHaveBeenCalledWith(5, { url: suspendedUrlOf(NORMAL_URL, 'Loading%20title', '0') }, expect.any(Function));
    expect(gsIndexedDb.addSuspendedTabInfo.mock.invocationCallOrder[0]).toBeLessThan(chrome.tabs.update.mock.invocationCallOrder[0]);
    expect(outcome).toEqual({ state: 'resolved', value: true });
    expect(chrome.tabs.sendMessage).not.toHaveBeenCalled();
  });

  // The content script is not asked and no tab info is saved: the title comes from the tab
  // info saved by an earlier suspension, and the scroll position is given up.
  it('suspends at once with the saved title and scroll position 0 when tab info was saved for the url', async () => {
    gsIndexedDb.fetchTabInfo.mockResolvedValue({ title: 'Saved title', url: NORMAL_URL });
    const outcome = await suspend(makeTab({ status: 'loading', title: 'example.com/page' }), 2);
    expect(gsIndexedDb.fetchTabInfo).toHaveBeenCalledWith(NORMAL_URL);
    expect(chrome.tabs.update).toHaveBeenCalledTimes(1);
    expect(chrome.tabs.update).toHaveBeenCalledWith(5, { url: suspendedUrlOf(NORMAL_URL, 'Saved%20title', '0') }, expect.any(Function));
    expect(outcome).toEqual({ state: 'resolved', value: true });
    expect(chrome.tabs.sendMessage).not.toHaveBeenCalled();
    expect(gsIndexedDb.addSuspendedTabInfo).not.toHaveBeenCalled();
  });

  // A page that never finishes loading never yields a usable capture either, so an
  // explicit request does not wait for one whatever the capture mode.
  it('suspends an explicit request at once with screen capture on too', async () => {
    await setOptions(gsStorage, { SCREEN_CAPTURE: '1' });
    const tab = makeTab({ status: 'loading', title: 'Loading title' });
    const outcome = await suspend(tab, 1);
    expect(gsIndexedDb.addSuspendedTabInfo).toHaveBeenCalledWith(expect.objectContaining({ title: 'Loading title', url: NORMAL_URL }));
    expect(chrome.tabs.update).toHaveBeenCalledTimes(1);
    expect(chrome.tabs.update).toHaveBeenCalledWith(5, { url: suspendedUrlOf(NORMAL_URL, 'Loading%20title', '0') }, expect.any(Function));
    expect(outcome).toEqual({ state: 'resolved', value: true });
    expect(chrome.tabs.sendMessage).not.toHaveBeenCalled();
  });

  // "Discard in place of suspend" turns every suspension capture-free, so a loading tab
  // with the option on takes the fast path from the start instead of waiting.
  it('discards a level-2 loading tab at once with discard in place of suspend and capture on', async () => {
    await setOptions(gsStorage, { SCREEN_CAPTURE: '1', DISCARD_IN_PLACE_OF_SUSPEND: true });
    gsIndexedDb.fetchTabInfo.mockResolvedValue({ title: 'Saved title', url: NORMAL_URL });
    const tab = makeTab({ status: 'loading', title: 'example.com/page' });
    tabsGetGives(tab);
    const outcome = await suspend(tab, 2);
    expect(gsTabDiscardManager.queueTabForDiscard).toHaveBeenCalledTimes(1);
    expect(gsTabDiscardManager.queueTabForDiscard).toHaveBeenCalledWith(tab);
    expect(chrome.tabs.update).not.toHaveBeenCalled();
    expect(gsIndexedDb.addSuspendedTabInfo).not.toHaveBeenCalled();
    expect(outcome).toEqual({ state: 'resolved', value: true });
    expect(chrome.tabs.sendMessage).not.toHaveBeenCalled();
  });

  it('discards a level-2 loading tab without saved info at once with discard in place of suspend and capture on', async () => {
    await setOptions(gsStorage, { SCREEN_CAPTURE: '1', DISCARD_IN_PLACE_OF_SUSPEND: true });
    const tab = makeTab({ status: 'loading', title: 'example.com/page' });
    tabsGetGives(tab);
    const outcome = await suspend(tab, 2);
    expect(gsTabDiscardManager.queueTabForDiscard).toHaveBeenCalledTimes(1);
    expect(gsTabDiscardManager.queueTabForDiscard).toHaveBeenCalledWith(tab);
    expect(chrome.tabs.update).not.toHaveBeenCalled();
    expect(gsIndexedDb.addSuspendedTabInfo).not.toHaveBeenCalled();
    expect(outcome).toEqual({ state: 'resolved', value: true });
    expect(chrome.tabs.sendMessage).not.toHaveBeenCalled();
  });

  it('waits for load when an explicit level-1 request opts out with waitForLoad', async () => {
    await setOptions(gsStorage, { SCREEN_CAPTURE: '1' });
    const tab = makeTab({ status: 'loading', title: 'New tab loading' });
    const promise = manager.queueTabForSuspensionAsPromise(tab, 1, { waitForLoad: true });
    await vi.advanceTimersByTimeAsync(QUEUE_CHECK_INTERVAL);
    expect(chrome.tabs.update).not.toHaveBeenCalled();
    expect(gsIndexedDb.addSuspendedTabInfo).not.toHaveBeenCalled();
    expect(manager.getQueuedTabDetails(tab)).toMatchObject({
      status: 'sleeping',
      requeues: 1,
      executionProps: { forceLevel: 1, waitForLoad: true, refetchTab: true },
    });
    manager.unqueueTabForSuspension(tab);
    await expect(promise).rejects.toBeDefined();
  });

  it('waits for load with waitForLoad when screen capture is off and no tab info was saved', async () => {
    const tab = makeTab({ status: 'loading', title: 'New tab loading' });
    const promise = manager.queueTabForSuspensionAsPromise(tab, 1, { waitForLoad: true });
    await vi.advanceTimersByTimeAsync(QUEUE_CHECK_INTERVAL);
    expect(chrome.tabs.update).not.toHaveBeenCalled();
    expect(gsIndexedDb.addSuspendedTabInfo).not.toHaveBeenCalled();
    expect(manager.getQueuedTabDetails(tab)).toMatchObject({
      status: 'sleeping',
      requeues: 1,
      executionProps: { forceLevel: 1, waitForLoad: true, refetchTab: true },
    });
    manager.unqueueTabForSuspension(tab);
    await expect(promise).rejects.toBeDefined();
  });

  it('waits for load with waitForLoad when discard in place of suspend is on', async () => {
    await setOptions(gsStorage, { SCREEN_CAPTURE: '1', DISCARD_IN_PLACE_OF_SUSPEND: true });
    const tab = makeTab({ status: 'loading', title: 'New tab loading' });
    tabsGetGives(tab);
    const promise = manager.queueTabForSuspensionAsPromise(tab, 1, { waitForLoad: true });
    await vi.advanceTimersByTimeAsync(QUEUE_CHECK_INTERVAL);
    expect(gsTabDiscardManager.queueTabForDiscard).not.toHaveBeenCalled();
    expect(chrome.tabs.update).not.toHaveBeenCalled();
    expect(gsIndexedDb.addSuspendedTabInfo).not.toHaveBeenCalled();
    expect(manager.getQueuedTabDetails(tab)).toMatchObject({
      status: 'sleeping',
      requeues: 1,
      executionProps: { forceLevel: 1, waitForLoad: true, refetchTab: true },
    });
    manager.unqueueTabForSuspension(tab);
    await expect(promise).rejects.toBeDefined();
  });

  // Tab info saved by an earlier suspension gives a title, not a favicon: a caller that asks
  // for the load still needs it (#598).
  it.each([
    ['screen capture off', {}],
    ['discard in place of suspend and screen capture on', { SCREEN_CAPTURE: '1', DISCARD_IN_PLACE_OF_SUSPEND: true }],
  ])('waits for load with waitForLoad when tab info was saved for the url, with %s', async (_label, options) => {
    await setOptions(gsStorage, options);
    gsIndexedDb.fetchTabInfo.mockResolvedValue({ title: 'Saved title', url: NORMAL_URL });
    const tab = makeTab({ status: 'loading', title: 'New tab loading' });
    tabsGetGives(tab);
    const promise = manager.queueTabForSuspensionAsPromise(tab, 1, { waitForLoad: true });
    const settled = promise.catch(() => 'cancelled');
    await vi.advanceTimersByTimeAsync(QUEUE_CHECK_INTERVAL);
    expect(gsTabDiscardManager.queueTabForDiscard).not.toHaveBeenCalled();
    expect(chrome.tabs.update).not.toHaveBeenCalled();
    expect(manager.getQueuedTabDetails(tab)).toMatchObject({ status: 'sleeping', requeues: 1, executionProps: { waitForLoad: true, refetchTab: true } });
    manager.unqueueTabForSuspension(tab);
    expect(await settled).toBe('cancelled');
  });

  // Whoever waits for the load is held up too: the Tab Health restore, by every tab it opened.
  it.each([
    ['the title saved earlier', 'Saved', {}],
    ['the title saved earlier, screen capture on', 'Saved', { SCREEN_CAPTURE: '1' }],
    ['its own title when none was saved', undefined, {}],
  ])('stops waiting for a page that never finishes loading, and suspends it with %s', async (_label, savedTitle, options) => {
    await setOptions(gsStorage, options);
    gsIndexedDb.fetchTabInfo.mockResolvedValue(savedTitle && { title: savedTitle, url: NORMAL_URL });
    const tab = makeTab({ status: 'loading', title: 'Loading' });
    chrome.tabs.get.mockImplementation((tabId, callback) => callback(tab));
    const outcome = track(manager.queueTabForSuspensionAsPromise(tab, 1, { waitForLoad: true }));
    await advance(25 * 1000);
    expect(chrome.tabs.update).not.toHaveBeenCalled();
    await advance(10 * 1000);
    expect(chrome.tabs.update).toHaveBeenCalledTimes(1);
    expect(chrome.tabs.update.mock.calls[0][1]).toEqual({ url: suspendedUrlOf(NORMAL_URL, savedTitle ?? 'Loading', 0) });
    expect(outcome).toEqual({ state: 'resolved', value: true });
  });

  it('leaves a loading tab alone if it navigated while its saved info was read', async () => {
    const held = deferred();
    gsIndexedDb.fetchTabInfo.mockReturnValueOnce(held.promise);
    const outcome = await suspend(makeTab({ status: 'loading' }), 1);
    tabsGetGives(makeTab({ url: 'https://example.com/elsewhere' }));
    held.resolve(null);
    await flush();
    expect(chrome.tabs.update).not.toHaveBeenCalled();
    expect(outcome).toEqual({ state: 'resolved', value: false });
  });

  it('keeps the discard decision across the saved-info wait without saving tab info', async () => {
    await setOptions(gsStorage, { SCREEN_CAPTURE: '1', DISCARD_IN_PLACE_OF_SUSPEND: true });
    const held = deferred();
    gsIndexedDb.fetchTabInfo.mockReturnValueOnce(held.promise);
    const tab = makeTab({ status: 'loading' });
    const outcome = await suspend(tab, 1);
    await setOptions(gsStorage, { DISCARD_IN_PLACE_OF_SUSPEND: false });
    held.resolve(null);
    await flush();
    expect(gsTabDiscardManager.queueTabForDiscard).toHaveBeenCalledTimes(1);
    expect(gsIndexedDb.addSuspendedTabInfo).not.toHaveBeenCalled();
    expect(chrome.tabs.update).not.toHaveBeenCalled();
    expect(outcome).toEqual({ state: 'resolved', value: true });
  });

  it('still waits at level 2 with screen capture on when no tab info was saved', async () => {
    await setOptions(gsStorage, { SCREEN_CAPTURE: '1' });
    const tab = makeTab({ status: 'loading', title: 'example.com/page' });
    const outcome = await suspend(tab, 2);
    expect(outcome.state).toBe('pending');
    expect(manager.getQueuedTabDetails(tab)).toMatchObject({
      status: 'sleeping',
      requeues: 1,
      executionProps: { forceLevel: 2, refetchTab: true },
    });
    expect(chrome.tabs.update).not.toHaveBeenCalled();
  });

  it('waits at level 2, refetches the tab and suspends it once loaded when no tab info was saved', async () => {
    const tab = makeTab({ status: 'loading', title: 'example.com/page' });
    tabsGetGives(makeTab({ title: 'Loaded title' }));
    const outcome = await suspend(tab, 2);
    expect(outcome.state).toBe('pending');
    expect(manager.getQueuedTabDetails(tab)).toMatchObject({
      status: 'sleeping',
      requeues: 1,
      executionProps: { forceLevel: 2, refetchTab: true },
    });
    expect(chrome.tabs.get).not.toHaveBeenCalled();

    await advance(REQUEUE_DELAY + QUEUE_CHECK_INTERVAL - 1);
    expect(chrome.tabs.get).not.toHaveBeenCalled();
    await advance(1);
    expect(chrome.tabs.get).toHaveBeenCalledTimes(1);
    expect(chrome.tabs.get).toHaveBeenCalledWith(5, expect.any(Function));
    expect(chrome.tabs.update).toHaveBeenCalledWith(5, { url: suspendedUrlOf(NORMAL_URL, 'Loaded%20title', '0') }, expect.any(Function));
    expect(outcome).toEqual({ state: 'resolved', value: true });
  });

  // Every requeue gives the job a fresh 60 s timeout, so what ends it is the overall
  // deadline of the queue, five job timeouts after the job was first run. The queue then
  // reports a timeout, and the timeout handler suspends the tab while it is still loading.
  // Kept on purpose (#546): a page that never finishes loading is what the deadline is
  // for, and the handler now suspends the live tab after its url and eligibility checks.
  // The queue's other bound, 100 requeues, falls one cycle later with the source's 3 s
  // requeue delay: the case pins when the tab is suspended, not which bound does it.
  it('suspends a level-2 request that never stops loading after 5 job timeouts, from the live tab', async () => {
    const tab = makeTab({ status: 'loading', title: 'As queued' });
    chrome.tabs.get.mockImplementation((tabId, callback) => callback(makeTab({ status: 'loading', title: 'As refetched' })));
    const outcome = await suspend(tab, 2);

    // The deadline is 5 job timeouts after the first run. The job is still sleeping when it
    // passes; the next run is the one the queue refuses to requeue.
    await advance(5 * JOB_TIMEOUT);
    expect(outcome.state).toBe('pending');
    expect(chrome.tabs.update).not.toHaveBeenCalled();
    expect(manager.getQueuedTabDetails(tab)).toMatchObject({ status: 'sleeping' });

    await advance(REQUEUE_DELAY + QUEUE_CHECK_INTERVAL);
    expect(exceptionSpy).toHaveBeenCalledTimes(1);
    expect(exceptionSpy.mock.calls[0][2]).toBe('timeout');
    expect(chrome.tabs.update).toHaveBeenCalledTimes(1);
    expect(chrome.tabs.update).toHaveBeenCalledWith(5, { url: suspendedUrlOf(NORMAL_URL, 'As%20refetched', '0') }, expect.any(Function));
    expect(outcome).toEqual({ state: 'resolved', value: true });
    expect(chrome.tabs.sendMessage).not.toHaveBeenCalled();
  });
});

describe('suspension flow for a tab that is already suspended', () => {
  const ALREADY_SUSPENDED = suspendedUrlOf(NORMAL_URL, 'Example', '0');

  it('refetches the tab, waits 3 seconds, refetches it again and resolves false', async () => {
    const tab = makeTab({ url: ALREADY_SUSPENDED });
    chrome.tabs.get.mockImplementation((tabId, callback) => callback(makeTab({ url: ALREADY_SUSPENDED })));
    const outcome = await suspend(tab, 1);
    expect(chrome.tabs.get).toHaveBeenCalledTimes(1);
    expect(outcome.state).toBe('pending');
    expect(manager.getQueuedTabDetails(tab)).toMatchObject({ status: 'sleeping', requeues: 1, executionProps: { refetchTab: true } });

    await advance(REQUEUE_DELAY + QUEUE_CHECK_INTERVAL);
    expect(chrome.tabs.get).toHaveBeenCalledTimes(2);
    expect(outcome).toEqual({ state: 'resolved', value: false });
    expect(manager.getQueuedTabDetails(tab)).toBeUndefined();

    await advance(10 * REQUEUE_DELAY);
    expect(chrome.tabs.get).toHaveBeenCalledTimes(2);
    expect(chrome.tabs.update).not.toHaveBeenCalled();
    expect(chrome.tabs.sendMessage).not.toHaveBeenCalled();
  });

  it('suspends the tab as refetched when it is no longer suspended by then', async () => {
    tabsGetGives(makeTab({ title: 'Reloaded' }));
    const outcome = await suspend(makeTab({ url: ALREADY_SUSPENDED }), 1);
    expect(chrome.tabs.get).toHaveBeenCalledTimes(1);
    expect(chrome.tabs.update).toHaveBeenCalledWith(5, { url: suspendedUrlOf(NORMAL_URL, 'Reloaded', '0') }, expect.any(Function));
    expect(gsIndexedDb.addSuspendedTabInfo).toHaveBeenCalledWith(expect.objectContaining({ url: NORMAL_URL, title: 'Reloaded' }));
    expect(outcome).toEqual({ state: 'resolved', value: true });
  });

  it.each([
    ['gives nothing', (tabId, callback) => callback(undefined)],
    ['fails with lastError', (tabId, callback) => withLastError('No tab with id: 5.', () => callback(undefined))],
  ])('resolves false when the refetch %s, the tab being gone', async (label, tabsGet) => {
    chrome.tabs.get.mockImplementation(tabsGet);
    const tab = makeTab({ url: ALREADY_SUSPENDED });
    const outcome = await suspend(tab, 1);
    expect(chrome.tabs.get).toHaveBeenCalledTimes(1);
    expect(outcome).toEqual({ state: 'resolved', value: false });
    expect(manager.getQueuedTabDetails(tab)).toBeUndefined();
    expect(chrome.tabs.update).not.toHaveBeenCalled();
    expect(chrome.tabs.sendMessage).not.toHaveBeenCalled();
  });

  it('resolves false when a loading tab is gone by the time it is refetched', async () => {
    tabsGetGives(undefined);
    const outcome = await suspend(makeTab({ status: 'loading' }), 2);
    await advance(REQUEUE_DELAY + QUEUE_CHECK_INTERVAL);
    expect(chrome.tabs.get).toHaveBeenCalledTimes(1);
    expect(outcome).toEqual({ state: 'resolved', value: false });
    expect(chrome.tabs.update).not.toHaveBeenCalled();
  });
});

describe('suspension flow with discard in place of suspend', () => {
  // The content script is still asked, since its status decides whether the tab may be
  // discarded, but nothing is saved for a tab that keeps its url, and no YouTube timestamp
  // is fetched (#546).
  it('queues the tab for discard, saving nothing for a tab that is not suspended', async () => {
    await setOptions(gsStorage, { DISCARD_IN_PLACE_OF_SUSPEND: true, ADD_YOUTUBE_TIMESTAMP: true });
    const tab = makeTab({ url: YOUTUBE_URL });
    const outcome = await suspend(tab, 1);
    expect(chrome.tabs.sendMessage).toHaveBeenCalledTimes(1);
    expect(gsIndexedDb.addSuspendedTabInfo).not.toHaveBeenCalled();
    expect(chrome.scripting.executeScript).not.toHaveBeenCalled();
    expect(chrome.alarms.clear).toHaveBeenCalledWith('5');
    expect(gsTabDiscardManager.queueTabForDiscard).toHaveBeenCalledTimes(1);
    expect(gsTabDiscardManager.queueTabForDiscard).toHaveBeenCalledWith(tab);
    expect(chrome.tabs.update).not.toHaveBeenCalled();
    expect(outcome).toEqual({ state: 'resolved', value: true });
  });

  // The option is read once, by the executor, and the decision handed down: turned off
  // between the executor's read and the suspension, it does not make the tab suspended
  // without the tab info the discard path never saved (#546).
  it('reads the discard option once and discards when it is turned off meanwhile', async () => {
    await setOptions(gsStorage, { DISCARD_IN_PLACE_OF_SUSPEND: true });
    const getOption = gsStorage.getOption;
    let reads = 0;
    vi.spyOn(gsStorage, 'getOption').mockImplementation((key) => {
      if (key === gsStorage.DISCARD_IN_PLACE_OF_SUSPEND && ++reads > 1) return Promise.resolve(false);
      return getOption(key);
    });
    const outcome = await suspend(makeTab(), 1);
    expect(reads).toBe(1);
    expect(gsTabDiscardManager.queueTabForDiscard).toHaveBeenCalledTimes(1);
    expect(chrome.tabs.update).not.toHaveBeenCalled();
    expect(outcome).toEqual({ state: 'resolved', value: true });
  });

  // The same decision reaches the timeout handler: an executor that chose to discard, and
  // so saved no tab info, and then hung, is not concluded by a suspension because the
  // option was turned off during the hang.
  it('discards at the timeout when the executor chose to discard and the option is turned off meanwhile', async () => {
    await setOptions(gsStorage, { DISCARD_IN_PLACE_OF_SUSPEND: true });
    chrome.tabs.sendMessage.mockImplementation(() => {});
    chrome.tabs.get.mockImplementation((tabId, callback) => callback(makeTab()));
    const getOption = gsStorage.getOption;
    let reads = 0;
    vi.spyOn(gsStorage, 'getOption').mockImplementation((key) => {
      if (key === gsStorage.DISCARD_IN_PLACE_OF_SUSPEND && ++reads > 1) return Promise.resolve(false);
      return getOption(key);
    });
    const outcome = await suspend(makeTab(), 1);
    await advance(JOB_TIMEOUT);
    expect(reads).toBe(1);
    expect(gsIndexedDb.addSuspendedTabInfo).not.toHaveBeenCalled();
    expect(chrome.tabs.update).not.toHaveBeenCalled();
    expect(gsTabDiscardManager.queueTabForDiscard).toHaveBeenCalledTimes(1);
    expect(outcome).toEqual({ state: 'resolved', value: true });
  });

  // The content script's status is judged with an await of its own before the discard; a
  // job unqueued during it must neither clear the tab's auto-suspend alarm nor discard it.
  it('does not clear the alarm or discard a tab unqueued while its status is judged', async () => {
    await setOptions(gsStorage, { DISCARD_IN_PLACE_OF_SUSPEND: true, ALWAYS_SUSPEND_LIST: 'example.com' });
    contentScriptAnswers({ status: 'formInput', scrollPos: '0' });
    const held = deferred();
    const checkAlwaysSuspendList = gsUtils.checkAlwaysSuspendList;
    let checks = 0;
    // the second check is the one of the content script's status, the first the queue's
    vi.spyOn(gsUtils, 'checkAlwaysSuspendList').mockImplementation((url) => {
      if (++checks === 2) return held.promise;
      return checkAlwaysSuspendList(url);
    });
    const tab = makeTab();
    const outcome = await suspend(tab, 2);
    expect(checks).toBe(2);
    expect(outcome.state).toBe('pending');

    manager.unqueueTabForSuspension(tab);
    held.resolve(true);
    await flush();
    expect(chrome.alarms.clear).not.toHaveBeenCalled();
    expect(gsTabDiscardManager.queueTabForDiscard).not.toHaveBeenCalled();
    expect(outcome).toEqual({ state: 'rejected', value: CANCELLED });
  });

  // The alarm is cleared with an await of its own: a job unqueued during it is not
  // discarded, and the tab's auto-suspend alarm is set again (#546).
  it('sets the alarm again and does not discard a tab unqueued while its alarm is cleared', async () => {
    await setOptions(gsStorage, { DISCARD_IN_PLACE_OF_SUSPEND: true, SUSPEND_TIME: '60' });
    const held = deferred();
    chrome.alarms.clear.mockReturnValueOnce(held.promise);
    chrome.alarms.create = vi.fn(async () => undefined);
    const tab = makeTab();
    const outcome = await suspend(tab, 1);
    expect(chrome.alarms.clear).toHaveBeenCalledWith('5');
    expect(outcome.state).toBe('pending');

    manager.unqueueTabForSuspension(tab);
    held.resolve(true);
    await flush();
    expect(gsTabDiscardManager.queueTabForDiscard).not.toHaveBeenCalled();
    expect(chrome.alarms.create).toHaveBeenCalledWith('5', expect.objectContaining({ when: expect.any(Number) }));
    expect(outcome).toEqual({ state: 'rejected', value: CANCELLED });
  });

  // The alarm is set again from the live tab, not from the snapshot the job was queued
  // with: a tab closed meanwhile gets no alarm, and one that has become the active tab is
  // judged as such (#546).
  it.each([
    ['is gone', undefined],
    ['has become the active tab', makeTab({ active: true })],
  ])('does not set the alarm again for a cancelled discard when the live tab %s', async (label, liveTab) => {
    await setOptions(gsStorage, { DISCARD_IN_PLACE_OF_SUSPEND: true, SUSPEND_TIME: '60', IGNORE_ACTIVE_TABS: true });
    const held = deferred();
    chrome.alarms.clear.mockReturnValueOnce(held.promise);
    chrome.alarms.create = vi.fn(async () => undefined);
    const tab = makeTab();
    const outcome = await suspend(tab, 1);
    expect(chrome.alarms.clear).toHaveBeenCalledWith('5');

    chrome.tabs.get.mockImplementation((tabId, callback) => callback(liveTab));
    manager.unqueueTabForSuspension(tab);
    held.resolve(true);
    await flush();
    expect(chrome.tabs.get).toHaveBeenCalledWith(5, expect.any(Function));
    expect(gsTabDiscardManager.queueTabForDiscard).not.toHaveBeenCalled();
    expect(chrome.alarms.create).not.toHaveBeenCalled();
    expect(outcome).toEqual({ state: 'rejected', value: CANCELLED });
  });

  // The timeout handler claims the job while the executor clears the alarm: the handler
  // owns the tab from then on and discards it itself, so the executor does not set the
  // alarm again on a tab about to be discarded (#546).
  it('does not set the alarm again when the timeout claims the job while its alarm is cleared', async () => {
    await setOptions(gsStorage, { DISCARD_IN_PLACE_OF_SUSPEND: true, SUSPEND_TIME: '60' });
    const held = deferred();
    chrome.alarms.clear.mockReturnValueOnce(held.promise);
    chrome.alarms.create = vi.fn(async () => undefined);
    const tab = makeTab();
    const outcome = await suspend(tab, 1);
    expect(chrome.alarms.clear).toHaveBeenCalledTimes(1);
    const answers = [];
    chrome.tabs.get.mockImplementation((tabId, callback) => { answers.push(callback); });

    await advance(JOB_TIMEOUT);
    expect(exceptionSpy).toHaveBeenCalledTimes(1);
    held.resolve(true);
    await flush();
    expect(manager.getQueuedTabDetails(tab)).toBeDefined();

    answers.splice(0).forEach((callback) => callback(makeTab()));
    await flush();
    expect(gsTabDiscardManager.queueTabForDiscard).toHaveBeenCalledTimes(1);
    expect(chrome.alarms.create).not.toHaveBeenCalled();
    expect(outcome).toEqual({ state: 'resolved', value: true });
  });

  it('does not discard a tab the content script reports as paused at level 2', async () => {
    await setOptions(gsStorage, { DISCARD_IN_PLACE_OF_SUSPEND: true });
    contentScriptAnswers({ status: 'tempWhitelist', scrollPos: '0' });
    const outcome = await suspend(makeTab(), 2);
    expect(gsTabDiscardManager.queueTabForDiscard).not.toHaveBeenCalled();
    expect(outcome).toEqual({ state: 'resolved', value: false });
  });
});

describe('suspension flow for a YouTube tab', () => {
  function injectionGives(result) {
    chrome.scripting.executeScript.mockImplementation((injection, callback) => callback([{ result }]));
  }

  it('asks the page for the playback time and suspends under a url carrying it', async () => {
    injectionGives(83);
    const tab = makeTab({ url: YOUTUBE_URL, title: 'Video' });
    const outcome = await suspend(tab, 1);

    expect(chrome.scripting.executeScript).toHaveBeenCalledTimes(1);
    expect(chrome.scripting.executeScript).toHaveBeenCalledWith(
      { target: { tabId: 5 }, func: expect.any(Function), args: [] },
      expect.any(Function),
    );
    const timestamped = `${YOUTUBE_URL}&t=83s`;
    expect(gsIndexedDb.addSuspendedTabInfo).toHaveBeenCalledWith(expect.objectContaining({ url: timestamped, title: 'Video' }));
    expect(chrome.tabs.update).toHaveBeenCalledWith(5, { url: suspendedUrlOf(timestamped, 'Video', '0') }, expect.any(Function));
    expect(outcome).toEqual({ state: 'resolved', value: true });
    // The tab object the caller queued is changed in place.
    expect(tab.url).toBe(timestamped);
  });

  it('replaces a timestamp the url already carries', async () => {
    injectionGives(83);
    await suspend(makeTab({ url: `${YOUTUBE_URL}&t=10s` }), 1);
    expect(chrome.tabs.update).toHaveBeenCalledWith(5, { url: suspendedUrlOf(`${YOUTUBE_URL}&t=83s`, 'Example', '0') }, expect.any(Function));
  });

  // The answer is tested with `!response`, so a playback time of 0 reads as no answer and
  // a timestamp the url already carries stays. Kept (#546): a video at 0 has nothing to
  // persist, and the stale timestamp costs a user one seek.
  it.each([
    ['the page answers 0', () => injectionGives(0)],
    ['the page answers nothing', () => injectionGives(undefined)],
    ['the injection fails with lastError', () => {
      chrome.scripting.executeScript.mockImplementation((injection, callback) => {
        withLastError('Cannot access contents of the page.', () => callback(undefined));
      });
    }],
  ])('keeps the url as it is when %s, and suspends', async (label, arrange) => {
    arrange();
    const outcome = await suspend(makeTab({ url: `${YOUTUBE_URL}&t=10s` }), 1);
    expect(chrome.scripting.executeScript).toHaveBeenCalledTimes(1);
    expect(chrome.tabs.update).toHaveBeenCalledWith(5, { url: suspendedUrlOf(`${YOUTUBE_URL}&t=10s`, 'Example', '0') }, expect.any(Function));
    expect(outcome).toEqual({ state: 'resolved', value: true });
  });

  it.each([
    ['the option is off', YOUTUBE_URL, false],
    ['the url is not a watch page of www.youtube.com over https', 'https://m.youtube.com/watch?v=abc123', true],
  ])('does not ask the page when %s', async (label, url, option) => {
    await setOptions(gsStorage, { ADD_YOUTUBE_TIMESTAMP: option });
    const outcome = await suspend(makeTab({ url }), 1);
    expect(chrome.scripting.executeScript).not.toHaveBeenCalled();
    expect(chrome.tabs.update).toHaveBeenCalledWith(5, { url: suspendedUrlOf(url, 'Example', '0') }, expect.any(Function));
    expect(outcome).toEqual({ state: 'resolved', value: true });
  });

  // Only a page of www.youtube.com at /watch is asked; a url that merely contains the
  // watch url, or a watch page of another host, is left as it is (#546).
  it.each([
    ['contains the watch url', `https://example.com/redirect?to=${YOUTUBE_URL}`],
    ['is a watch path on another host', 'https://www.youtube.com.example.com/watch?v=abc123'],
    ['is the YouTube origin on another path', 'https://www.youtube.com/playlist?list=abc'],
  ])('leaves alone a url that %s, asking the page nothing', async (label, url) => {
    injectionGives(7);
    await suspend(makeTab({ url }), 1);
    expect(chrome.scripting.executeScript).not.toHaveBeenCalled();
    expect(chrome.tabs.update).toHaveBeenCalledWith(5, { url: suspendedUrlOf(url, 'Example', '0') }, expect.any(Function));
  });

  // Run against a stubbed document: see the header comment.
  it('injects a function that reads the whole seconds of the main video, or 0 without one', async () => {
    injectionGives(83);
    await suspend(makeTab({ url: YOUTUBE_URL }), 1);
    const injected = chrome.scripting.executeScript.mock.calls[0][0].func;

    const querySelector = vi.fn(() => ({ currentTime: 83.9 }));
    vi.stubGlobal('document', { querySelector });
    expect(injected()).toBe(83);
    expect(querySelector).toHaveBeenCalledWith('video.video-stream.html5-main-video');
    querySelector.mockReturnValue(null);
    expect(injected()).toBe(0);
  });
});

describe('unqueueTabForSuspension during the flow', () => {
  it('rejects a job that is still queued, which then never runs', async () => {
    const tab = makeTab();
    const outcome = track(manager.queueTabForSuspensionAsPromise(tab, 1));
    await flush();
    expect(manager.getQueuedTabDetails(tab)).toMatchObject({ status: 'queued' });

    manager.unqueueTabForSuspension(tab);
    await flush();
    expect(outcome).toEqual({ state: 'rejected', value: CANCELLED });

    await advance(2 * JOB_TIMEOUT);
    expect(chrome.tabs.sendMessage).not.toHaveBeenCalled();
    expect(chrome.tabs.update).not.toHaveBeenCalled();
    expect(exceptionSpy).not.toHaveBeenCalled();
  });

  it('rejects a job that is in progress, and its timeout never fires', async () => {
    chrome.tabs.sendMessage.mockImplementation(() => {});
    const tab = makeTab();
    const outcome = await suspend(tab, 1);
    expect(manager.isSuspensionInProgress(tab)).toBe(true);

    manager.unqueueTabForSuspension(tab);
    await flush();
    expect(outcome).toEqual({ state: 'rejected', value: CANCELLED });
    expect(manager.getQueuedTabDetails(tab)).toBeUndefined();

    await advance(2 * JOB_TIMEOUT);
    expect(exceptionSpy).not.toHaveBeenCalled();
    expect(chrome.tabs.update).not.toHaveBeenCalled();
  });

  // The executor of a cancelled job is still awaiting the content script when the job is
  // unqueued; when the answer comes it must find the job gone and stop, saving nothing and
  // navigating nowhere, as the capture paths already do (#546).
  it('does not suspend the tab of a cancelled job when the content script answers afterwards', async () => {
    let answer;
    chrome.tabs.sendMessage.mockImplementation((tabId, message, options, callback) => { answer = callback; });
    const tab = makeTab();
    const outcome = await suspend(tab, 2);

    manager.unqueueTabForSuspension(tab);
    await flush();
    expect(outcome).toEqual({ state: 'rejected', value: CANCELLED });
    expect(chrome.tabs.update).not.toHaveBeenCalled();

    answer({ status: 'normal', scrollPos: '340' });
    await flush();
    expect(gsIndexedDb.addSuspendedTabInfo).not.toHaveBeenCalled();
    expect(chrome.tabs.update).not.toHaveBeenCalled();
    expect(outcome).toEqual({ state: 'rejected', value: CANCELLED });
    expect(vi.getTimerCount()).toBe(0);
  });

  // The request reads settings before it enters the queue: cancelled there, it must not enter
  // it afterwards (#633).
  it('rejects a request cancelled before it entered the queue, and not a later one', async () => {
    const tab = makeTab();
    const cancelled = track(manager.queueTabForSuspensionAsPromise(tab, 2));
    const otherTab = track(manager.queueTabForSuspensionAsPromise(makeTab({ id: 6 }), 2));
    expect(manager.getQueuedTabDetails(tab)).toBeUndefined();
    manager.unqueueTabForSuspension(tab);
    await flush();
    expect(cancelled).toEqual({ state: 'rejected', value: CANCELLED });
    expect(manager.getQueuedTabDetails(tab)).toBeUndefined();

    const again = await suspend(tab, 2);
    expect(again).toEqual({ state: 'resolved', value: true });
    expect(otherTab).toEqual({ state: 'resolved', value: true });
  });

  it('returns undefined for a tab that is not queued', () => {
    expect(manager.unqueueTabForSuspension(makeTab({ id: 77 }))).toBeUndefined();
  });
});

describe('suspension flow when the queue times the job out', () => {
  // The handler looks at the live tab before suspending: gone, navigated away from the url
  // the job was queued for, or no longer eligible at the job's force level, and the job
  // resolves false instead of suspending from a stale snapshot (#546).
  it('resolves false at the timeout when the tab is no longer eligible, judged on the live tab', async () => {
    chrome.tabs.sendMessage.mockImplementation(() => {});
    const tab = makeTab();
    const outcome = await suspend(tab, 2);
    expect(manager.isSuspensionInProgress(tab)).toBe(true);

    await setOptions(gsStorage, { WHITELIST: 'example.com' });
    tgs.isCurrentFocusedTab.mockResolvedValue(true);
    tgs.isCurrentFocusedTab.mockClear();

    await advance(JOB_TIMEOUT - 1);
    expect(outcome.state).toBe('pending');
    expect(exceptionSpy).not.toHaveBeenCalled();

    await advance(1);
    expect(exceptionSpy).toHaveBeenCalledTimes(1);
    // The handler claims the job, marking the props it was given (#546).
    expect(exceptionSpy.mock.calls[0].slice(0, 3)).toEqual([tab, { forceLevel: 2, precaptureUrl: NORMAL_URL, discardInPlaceOfSuspend: false, claimedByTimeout: true }, 'timeout']);
    expect(chrome.tabs.get).toHaveBeenCalledWith(5, expect.any(Function));
    expect(tgs.isCurrentFocusedTab).toHaveBeenCalled();
    expect(chrome.tabs.update).not.toHaveBeenCalled();
    expect(gsIndexedDb.addSuspendedTabInfo).not.toHaveBeenCalled();
    expect(outcome).toEqual({ state: 'resolved', value: false });
    expect(manager.getQueuedTabDetails(tab)).toBeUndefined();
  });

  it.each([
    ['has navigated', makeTab({ url: 'https://example.com/other' })],
    ['is gone', undefined],
  ])('resolves false at the timeout when the live tab %s', async (label, liveTab) => {
    chrome.tabs.sendMessage.mockImplementation(() => {});
    chrome.tabs.get.mockImplementation((tabId, callback) => callback(liveTab));
    const tab = makeTab();
    const outcome = await suspend(tab, 1);
    await advance(JOB_TIMEOUT);
    expect(exceptionSpy).toHaveBeenCalledTimes(1);
    expect(chrome.tabs.update).not.toHaveBeenCalled();
    expect(outcome).toEqual({ state: 'resolved', value: false });
  });

  // The handler's own awaits are windows too: a job unqueued while the live tab is being
  // read must not be suspended when the read completes.
  it('does not suspend at the timeout a job unqueued while the live tab is being read', async () => {
    chrome.tabs.sendMessage.mockImplementation(() => {});
    let answer;
    chrome.tabs.get.mockImplementation((tabId, callback) => { answer = callback; });
    const tab = makeTab();
    const outcome = await suspend(tab, 1);
    await advance(JOB_TIMEOUT);
    expect(exceptionSpy).toHaveBeenCalledTimes(1);
    expect(outcome.state).toBe('pending');

    manager.unqueueTabForSuspension(tab);
    await flush();
    expect(outcome).toEqual({ state: 'rejected', value: CANCELLED });
    answer(makeTab());
    await flush();
    expect(chrome.tabs.update).not.toHaveBeenCalled();
    expect(outcome).toEqual({ state: 'rejected', value: CANCELLED });
  });

  // A job that refetched its tab works on the url it refetched; the handler compares the
  // live tab with that one, not with the url the job was queued with.
  it('suspends at the timeout the page the job refetched, not the one it was queued with', async () => {
    chrome.tabs.sendMessage.mockImplementation(() => {});
    const refetched = 'https://example.com/after-redirect';
    chrome.tabs.get.mockImplementation((tabId, callback) => callback(makeTab({ url: refetched })));
    const outcome = await suspend(makeTab({ status: 'loading' }), 2);
    await advance(REQUEUE_DELAY + QUEUE_CHECK_INTERVAL);
    expect(chrome.tabs.sendMessage).toHaveBeenCalledTimes(1);
    await advance(JOB_TIMEOUT);
    expect(chrome.tabs.update).toHaveBeenCalledWith(5, { url: suspendedUrlOf(refetched, 'Example', '0') }, expect.any(Function));
    expect(outcome).toEqual({ state: 'resolved', value: true });
  });

  // The live tab is the one suspended: its title is the one the placeholder shows.
  it('suspends the live tab at the timeout when it is still eligible and on the same url', async () => {
    chrome.tabs.sendMessage.mockImplementation(() => {});
    chrome.tabs.get.mockImplementation((tabId, callback) => callback(makeTab({ title: 'Live title' })));
    const outcome = await suspend(makeTab(), 2);
    await advance(JOB_TIMEOUT);
    expect(chrome.tabs.update).toHaveBeenCalledTimes(1);
    expect(chrome.tabs.update).toHaveBeenCalledWith(5, { url: suspendedUrlOf(NORMAL_URL, 'Live%20title', '0') }, expect.any(Function));
    expect(outcome).toEqual({ state: 'resolved', value: true });
  });

  // No suspended url had been computed when the job hung, so one is rebuilt from the tab
  // as queued: scroll position 0 and no YouTube timestamp.
  it('uses a url rebuilt from the queued tab when none had been computed', async () => {
    chrome.tabs.sendMessage.mockImplementation(() => {});
    chrome.tabs.get.mockImplementation((tabId, callback) => callback(makeTab({ url: YOUTUBE_URL })));
    const outcome = await suspend(makeTab({ url: YOUTUBE_URL }), 1);
    await advance(JOB_TIMEOUT);
    expect(exceptionSpy.mock.calls[0][1].suspendedUrl).toBeUndefined();
    expect(chrome.scripting.executeScript).not.toHaveBeenCalled();
    expect(chrome.tabs.update).toHaveBeenCalledWith(5, { url: suspendedUrlOf(YOUTUBE_URL, 'Example', '0') }, expect.any(Function));
    expect(outcome).toEqual({ state: 'resolved', value: true });
  });

  // Here the job hangs in the navigation itself, which chrome never answers. The handler
  // navigates a second time, to the url the executor had computed.
  it('uses the url the executor had computed, navigating a second time', async () => {
    contentScriptAnswers({ status: 'normal', scrollPos: '340' });
    chrome.tabs.update.mockImplementationOnce(() => {});
    const tab = makeTab();
    const outcome = await suspend(tab, 1);
    const computed = suspendedUrlOf(NORMAL_URL, 'Example', '340');
    expect(chrome.tabs.update).toHaveBeenCalledTimes(1);
    expect(outcome.state).toBe('pending');

    await advance(JOB_TIMEOUT);
    expect(exceptionSpy.mock.calls[0][1]).toEqual({ forceLevel: 1, precaptureUrl: NORMAL_URL, discardInPlaceOfSuspend: false, suspendedUrl: computed, claimedByTimeout: true });
    expect(chrome.tabs.update).toHaveBeenCalledTimes(2);
    expect(chrome.tabs.update).toHaveBeenNthCalledWith(1, 5, { url: computed }, expect.any(Function));
    expect(chrome.tabs.update).toHaveBeenNthCalledWith(2, 5, { url: computed }, expect.any(Function));
    expect(outcome).toEqual({ state: 'resolved', value: true });
  });

  // The executor navigated and only chrome's answer is late: the live tab is already on
  // this job's suspended url. That is the suspension succeeding, not a navigation away.
  it('resolves true without navigating again when the live tab is already on its suspended url', async () => {
    chrome.tabs.update.mockImplementationOnce(() => {});
    const tab = makeTab();
    const outcome = await suspend(tab, 1);
    const computed = suspendedUrlOf(NORMAL_URL, 'Example', '0');
    expect(chrome.tabs.update).toHaveBeenCalledTimes(1);
    chrome.tabs.get.mockImplementation((tabId, callback) => callback(makeTab({ url: computed })));

    await advance(JOB_TIMEOUT);
    expect(chrome.tabs.update).toHaveBeenCalledTimes(1);
    expect(outcome).toEqual({ state: 'resolved', value: true });
  });

  // The executor's navigation has started and not committed yet: chrome reports the
  // suspended url as the pending one. That is the suspension under way, and the handler
  // does not navigate a second time (#546).
  it('resolves true without navigating again when the live tab is navigating to its suspended url', async () => {
    chrome.tabs.update.mockImplementationOnce(() => {});
    const tab = makeTab();
    const outcome = await suspend(tab, 1);
    const computed = suspendedUrlOf(NORMAL_URL, 'Example', '0');
    expect(chrome.tabs.update).toHaveBeenCalledTimes(1);
    chrome.tabs.get.mockImplementation((tabId, callback) => callback(makeTab({ pendingUrl: computed })));

    await advance(JOB_TIMEOUT);
    expect(chrome.tabs.update).toHaveBeenCalledTimes(1);
    expect(outcome).toEqual({ state: 'resolved', value: true });
  });

  // A navigation the user started has not committed yet: chrome reports another page as
  // the pending url. The tab is leaving the page the job is about, and is left alone (#546).
  it('resolves false without navigating when the live tab is navigating to another page', async () => {
    chrome.tabs.sendMessage.mockImplementation(() => {});
    chrome.tabs.get.mockImplementation((tabId, callback) => callback(makeTab({ pendingUrl: 'https://example.com/other' })));
    const outcome = await suspend(makeTab(), 1);
    await advance(JOB_TIMEOUT);
    expect(exceptionSpy).toHaveBeenCalledTimes(1);
    expect(chrome.tabs.update).not.toHaveBeenCalled();
    expect(outcome).toEqual({ state: 'resolved', value: false });
  });

  // A loading tab is suspended early from the url it was refetched with. When chrome is
  // late to answer that navigation, the handler finds the live tab on the suspended page of
  // that url, not of the one the job was queued with, and takes it for a success (#546).
  it('resolves true at the timeout for a loading tab already suspended from its refetched url', async () => {
    const redirected = 'https://example.com/after-redirect';
    gsIndexedDb.fetchTabInfo.mockImplementation(async (url) => (url === redirected ? { title: 'Saved', url } : null));
    chrome.tabs.update.mockImplementationOnce(() => {});
    chrome.tabs.get.mockImplementation((tabId, callback) => callback(makeTab({ url: redirected, status: 'loading' })));
    const outcome = await suspend(makeTab({ status: 'loading' }), 2);
    await advance(REQUEUE_DELAY + QUEUE_CHECK_INTERVAL);
    const computed = suspendedUrlOf(redirected, 'Saved', '0');
    expect(chrome.tabs.update).toHaveBeenCalledWith(5, { url: computed }, expect.any(Function));
    chrome.tabs.get.mockImplementation((tabId, callback) => callback(makeTab({ url: computed })));

    await advance(JOB_TIMEOUT);
    expect(exceptionSpy).toHaveBeenCalledTimes(1);
    expect(chrome.tabs.update).toHaveBeenCalledTimes(1);
    expect(outcome).toEqual({ state: 'resolved', value: true });
  });

  it('resolves false when the forced navigation fails', async () => {
    chrome.tabs.sendMessage.mockImplementation(() => {});
    chrome.tabs.update.mockImplementation((tabId, props, callback) => {
      withLastError('No tab with id: 5.', () => callback(undefined));
    });
    const outcome = await suspend(makeTab(), 1);
    await advance(JOB_TIMEOUT);
    expect(outcome).toEqual({ state: 'resolved', value: false });
  });
});

describe('suspension flow when the executor resumes after the timeout claimed the job', () => {
  // The handler claims the job before its first await. From then on the job is the
  // handler's to settle: an executor resuming afterwards does not resolve or requeue it,
  // so the job stays queued and the forced suspension goes through (#546).
  function holdLiveTabReads() {
    const answers = [];
    chrome.tabs.get.mockImplementation((tabId, callback) => { answers.push(callback); });
    return {
      count: () => answers.length,
      answer: (tab) => answers.splice(0).forEach((callback) => callback(tab)),
    };
  }

  it('suspends the tab when the executor resumes from its state write after the claim', async () => {
    const held = deferred();
    vi.spyOn(tgs, 'setTabStatePropForTabId').mockReturnValueOnce(held.promise);
    const tab = makeTab();
    const outcome = await suspend(tab, 1);
    expect(tgs.setTabStatePropForTabId).toHaveBeenCalledTimes(1);
    const reads = holdLiveTabReads();

    await advance(JOB_TIMEOUT);
    expect(exceptionSpy).toHaveBeenCalledTimes(1);
    held.resolve();
    await flush();
    expect(outcome.state).toBe('pending');
    expect(manager.getQueuedTabDetails(tab)).toBeDefined();

    reads.answer(makeTab());
    await flush();
    expect(chrome.tabs.update).toHaveBeenCalledTimes(1);
    expect(chrome.tabs.update).toHaveBeenCalledWith(5, { url: suspendedUrlOf(NORMAL_URL, 'Example', '0') }, expect.any(Function));
    expect(outcome).toEqual({ state: 'resolved', value: true });
  });

  it('suspends the tab when the executor\'s navigation fails after the claim', async () => {
    let failUpdate;
    chrome.tabs.update.mockImplementationOnce((tabId, props, callback) => {
      failUpdate = () => withLastError('Cannot navigate.', () => callback(undefined));
    });
    const tab = makeTab();
    const outcome = await suspend(tab, 1);
    expect(chrome.tabs.update).toHaveBeenCalledTimes(1);
    const reads = holdLiveTabReads();

    await advance(JOB_TIMEOUT);
    failUpdate();
    await flush();
    expect(outcome.state).toBe('pending');

    reads.answer(makeTab());
    await flush();
    expect(chrome.tabs.update).toHaveBeenCalledTimes(2);
    expect(outcome).toEqual({ state: 'resolved', value: true });
  });

  it('does not requeue a loading tab the executor resumes on after the claim', async () => {
    const held = deferred();
    gsIndexedDb.fetchTabInfo.mockReturnValueOnce(held.promise);
    const tab = makeTab({ status: 'loading' });
    const outcome = await suspend(tab, 1);
    expect(gsIndexedDb.fetchTabInfo).toHaveBeenCalledTimes(1);
    const reads = holdLiveTabReads();

    await advance(JOB_TIMEOUT);
    expect(reads.count()).toBe(1);
    held.resolve(null);
    await advance(REQUEUE_DELAY + QUEUE_CHECK_INTERVAL);
    // only the handler's read: the executor did not run again
    expect(reads.count()).toBe(1);
    expect(outcome.state).toBe('pending');

    reads.answer(makeTab());
    await flush();
    expect(chrome.tabs.update).toHaveBeenCalledTimes(1);
    expect(outcome).toEqual({ state: 'resolved', value: true });
  });

  // An executor that throws after the claim is reported to the exception handler, which
  // leaves the job to the timeout handler instead of resolving it false.
  it('suspends the tab when the executor throws after the claim', async () => {
    let failSave;
    gsIndexedDb.addSuspendedTabInfo.mockImplementationOnce(() => new Promise((resolve, reject) => { failSave = reject; }));
    const tab = makeTab();
    const outcome = await suspend(tab, 1);
    expect(gsIndexedDb.addSuspendedTabInfo).toHaveBeenCalledTimes(1);
    const reads = holdLiveTabReads();

    await advance(JOB_TIMEOUT);
    failSave(new Error('QuotaExceededError'));
    await flush();
    expect(exceptionSpy).toHaveBeenCalledTimes(2);
    expect(outcome.state).toBe('pending');

    reads.answer(makeTab());
    await flush();
    expect(chrome.tabs.update).toHaveBeenCalledTimes(1);
    expect(outcome).toEqual({ state: 'resolved', value: true });
  });
});

describe('suspension flow when the executor throws', () => {
  it('hands the error to the exception handler as the exception type, and resolves false', async () => {
    const boom = new Error('boom');
    gsIndexedDb.addSuspendedTabInfo.mockRejectedValue(boom);
    const warning = vi.spyOn(gsUtils, 'warning');
    const tab = makeTab();
    const outcome = await suspend(tab, 1);

    expect(exceptionSpy).toHaveBeenCalledTimes(1);
    expect(exceptionSpy.mock.calls[0].slice(0, 3)).toEqual([tab, { forceLevel: 1, precaptureUrl: NORMAL_URL, discardInPlaceOfSuspend: false }, boom]);
    expect(warning).toHaveBeenCalledWith(5, 'suspensionQueue', 'Failed to suspend tab: Error: boom');
    expect(outcome).toEqual({ state: 'resolved', value: false });
    expect(manager.getQueuedTabDetails(tab)).toBeUndefined();
    expect(chrome.tabs.update).not.toHaveBeenCalled();

    await advance(2 * JOB_TIMEOUT);
    expect(exceptionSpy).toHaveBeenCalledTimes(1);
    expect(chrome.tabs.update).not.toHaveBeenCalled();
  });

  // An answer that is not an object counts as no answer: status unknown, scroll position
  // 0, and a warning naming what came back, so that it can be seen in the logs (#546).
  it.each([
    ['a string', 'busy'],
    ['an empty string', ''],
    ['the number 0', 0],
    ['false', false],
    ['an array', []],
  ])('treats a content script answer that is %s as no answer, warns, and suspends', async (label, answer) => {
    contentScriptAnswers(answer);
    const warning = vi.spyOn(gsUtils, 'warning');
    const outcome = await suspend(makeTab(), 2);
    expect(exceptionSpy).not.toHaveBeenCalled();
    expect(warning).toHaveBeenCalledWith(5, 'suspensionQueue', 'Unexpected content script answer', answer);
    expect(chrome.tabs.update).toHaveBeenCalledWith(5, { url: suspendedUrlOf(NORMAL_URL, 'Example', '0') }, expect.any(Function));
    expect(outcome).toEqual({ state: 'resolved', value: true });
  });
});

describe('queueTabForSuspension', () => {
  it('returns undefined and suspends the tab', async () => {
    expect(manager.queueTabForSuspension(makeTab(), 1)).toBeUndefined();
    await flush();
    await advance(QUEUE_CHECK_INTERVAL);
    expect(chrome.tabs.update).toHaveBeenCalledTimes(1);
  });

  it('logs the rejection of a cancelled job and does not throw', async () => {
    const log = vi.spyOn(gsUtils, 'log');
    const unhandled = vi.fn();
    process.on('unhandledRejection', unhandled);
    try {
      const tab = makeTab();
      manager.queueTabForSuspension(tab, 1);
      await flush();
      manager.unqueueTabForSuspension(tab);
      await flush();
      await flush();
      expect(log).toHaveBeenCalledWith(5, 'suspensionQueue', CANCELLED);
      expect(unhandled).not.toHaveBeenCalled();
    }
    finally {
      process.off('unhandledRejection', unhandled);
    }
  });
});
