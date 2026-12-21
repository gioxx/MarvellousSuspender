import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { tgs } from '../src/js/tgs.js';
import { gsMessages } from '../src/js/gsMessages.js';
import { gsStorage } from '../src/js/gsStorage.js';
import { gsTabCheckManager } from '../src/js/gsTabCheckManager.js';
import { gsUtils } from '../src/js/gsUtils.js';

// A tab suspended right after it loads or gains focus has its queued check cancelled by the
// suspension, while the listener that saw the load or the focus is still awaiting it (#615).
const tab = {
  id: 7, windowId: 1, index: 0, active: true, status: 'complete', discarded: false,
  url: 'https://example.com/',
};

beforeEach(() => {
  vi.spyOn(gsUtils, 'log').mockImplementation(() => {});
  vi.spyOn(gsUtils, 'warning').mockImplementation(() => {});
  vi.spyOn(gsStorage, 'getOption').mockResolvedValue(false);
  vi.spyOn(gsTabCheckManager, 'queueTabCheckAsPromise').mockRejectedValue('Queued tab job cancelled externally');
  // no content script answers, so the listener falls back to the queued check
  vi.spyOn(gsMessages, 'sendMessageToTab').mockImplementation((tabId, message, severity, callback) => callback?.('no receiver'));
  chrome.tabs.sendMessage = vi.fn().mockResolvedValue(undefined);
  chrome.tabs.get = vi.fn((tabId, callback) => (callback ? callback(tab) : Promise.resolve(tab)));
  chrome.alarms.clear = vi.fn().mockResolvedValue(true);
  chrome.alarms.create = vi.fn().mockResolvedValue(undefined);
  chrome.action = { setIcon: vi.fn((details, callback) => callback?.()) };
});

afterEach(() => {
  vi.restoreAllMocks();
  delete chrome.tabs.sendMessage;
  delete chrome.tabs.get;
  delete chrome.alarms.clear;
  delete chrome.alarms.create;
  delete chrome.action;
});

describe('a tab check cancelled by a suspension (#615)', () => {
  // The rest of each handler would work from the tab as it was before the suspension.
  it('stops the handler of a tab that finished loading, without rejecting', async () => {
    const init = vi.spyOn(gsMessages, 'sendInitTabToContentScript').mockImplementation(() => {});
    await expect(tgs.handleUnsuspendedTabStateChanged(tab, { status: 'complete' })).resolves.not.toThrow();
    expect(gsTabCheckManager.queueTabCheckAsPromise).toHaveBeenCalledWith(tab, {}, 0);
    expect(init).not.toHaveBeenCalled();
  });

  it('stops the handler of a tab that gained focus, without rejecting', async () => {
    await expect(tgs.handleTabFocusChanged(tab.id, tab.windowId)).resolves.not.toThrow();
    expect(gsTabCheckManager.queueTabCheckAsPromise).toHaveBeenCalledWith(tab, {}, 0);
    expect(chrome.action.setIcon).not.toHaveBeenCalled();
  });
});
