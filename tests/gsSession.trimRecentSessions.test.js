import { afterEach, describe, expect, it, vi } from 'vitest';
import { gsChrome } from '../src/js/gsChrome.js';
import { gsIndexedDb } from '../src/js/gsIndexedDb.js';
import { gsSession } from '../src/js/gsSession.js';
import { gsStorage } from '../src/js/gsStorage.js';
import { gsTabCheckManager } from '../src/js/gsTabCheckManager.js';
import { gsUtils } from '../src/js/gsUtils.js';

afterEach(() => {
  vi.restoreAllMocks();
  delete chrome.alarms.create;
  delete chrome.alarms.clear;
});

// The trim itself is covered by gsIndexedDb.trimDbItems.test.js; these check that
// startup passes the setting in, so the setting cannot quietly do nothing (#587).
describe('recent sessions trim at startup (#587)', () => {
  it('trims to the stored setting', async () => {
    vi.spyOn(gsStorage, 'getRecentSessionsMax').mockResolvedValue(12);
    const trim = vi.spyOn(gsIndexedDb, 'trimDbItems').mockResolvedValue();
    await gsSession.trimRecentSessions();
    expect(trim).toHaveBeenCalledTimes(1);
    expect(trim).toHaveBeenCalledWith(12);
  });

  it('falls back to the default of 5 when the setting cannot be read', async () => {
    vi.spyOn(gsStorage, 'getRecentSessionsMax').mockRejectedValue(new Error('storage unavailable'));
    const trim = vi.spyOn(gsIndexedDb, 'trimDbItems').mockResolvedValue();
    await gsSession.trimRecentSessions();
    expect(trim).toHaveBeenCalledTimes(1);
    expect(trim).toHaveBeenCalledWith(5);
  });

  it('passes the setting in on a normal browser start', async () => {
    vi.spyOn(gsChrome, 'tabsQuery').mockResolvedValue([]);
    // updateCurrentSession() runs unawaited at the end: give it no windows to save.
    vi.spyOn(gsChrome, 'windowsGetAll').mockResolvedValue([]);
    vi.spyOn(gsChrome, 'tabGroupsGetAll').mockResolvedValue([]);
    vi.spyOn(gsStorage, 'fetchLastVersion').mockResolvedValue(chrome.runtime.getManifest().version);
    vi.spyOn(gsIndexedDb, 'fetchLastSession').mockResolvedValue(null);
    vi.spyOn(gsTabCheckManager, 'performInitialisationTabChecks').mockResolvedValue([]);
    // The favicon repair pass that follows the trim: skip its settle delay and alarm.
    vi.spyOn(gsUtils, 'setTimeout').mockResolvedValue();
    chrome.alarms.create = vi.fn();
    chrome.alarms.clear = vi.fn();
    vi.spyOn(gsStorage, 'getRecentSessionsMax').mockResolvedValue(12);
    const trim = vi.spyOn(gsIndexedDb, 'trimDbItems').mockResolvedValue();

    await gsSession.runStartupChecks();

    expect(trim).toHaveBeenCalledTimes(1);
    expect(trim).toHaveBeenCalledWith(12);
  });
});
