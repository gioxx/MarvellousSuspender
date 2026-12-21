import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { gsUtils } from '../src/js/gsUtils.js';
import { tgs } from '../src/js/tgs.js';

// Tab Health matches a grouped New Tab page to a saved suspended tab by the saved group's
// title and colour (#565), so the saved session has to follow a group's renames and new
// colours, not only tab and window events.

beforeAll(async () => {
  // background.js checks for a service worker scope at load; Node has none.
  globalThis.self ??= globalThis;
  globalThis.ServiceWorkerGlobalScope ??= function ServiceWorkerGlobalScope() {};
  const event = () => {
    const listeners = [];
    return {
      addListener: (fn) => listeners.push(fn),
      removeListener() {},
      hasListener: () => false,
      _fire: (...args) => listeners.forEach((fn) => fn(...args)),
    };
  };
  chrome.runtime.onSuspend = event();
  chrome.runtime.onSuspendCanceled = event();
  chrome.tabGroups.onCreated = event();
  chrome.alarms.get = async () => undefined;
  chrome.alarms.getAll = async () => [];
  chrome.alarms.create = async () => {};
  chrome.alarms.clear = async () => true;
  chrome.tabs.query = async () => [];
  chrome.windows.getLastFocused = async () => undefined;
  globalThis.addEventListener ??= () => {};
  chrome.action = { setIcon: (details, cb) => cb?.(), setBadgeText: async () => {}, setBadgeBackgroundColor: async () => {}, setTitle: async () => {} };
  vi.spyOn(gsUtils, 'log').mockImplementation(() => {});
  vi.spyOn(gsUtils, 'error').mockImplementation(() => {});
  vi.spyOn(gsUtils, 'warning').mockImplementation(() => {});
  await import('../src/js/background.js');
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe('the saved session follows tab groups (#565)', () => {
  it('is saved again when a group is renamed or recoloured', async () => {
    vi.spyOn(tgs, 'handleTabGroupUpdated').mockResolvedValue();
    const queue = vi.spyOn(tgs, 'queueSessionTimer').mockImplementation(() => {});

    chrome.tabGroups.onUpdated._fire({ id: 7, title: 'Work', color: 'blue' });

    await vi.waitFor(() => expect(queue).toHaveBeenCalledTimes(1));
  });

  it('is saved again when a group is created', async () => {
    vi.spyOn(tgs, 'handleTabGroupCreated').mockResolvedValue();
    const queue = vi.spyOn(tgs, 'queueSessionTimer').mockImplementation(() => {});

    chrome.tabGroups.onCreated._fire({ id: 8, title: 'Work', color: 'blue' });

    await vi.waitFor(() => expect(queue).toHaveBeenCalledTimes(1));
  });
});
