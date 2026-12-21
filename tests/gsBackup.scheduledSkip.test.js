import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { gsBackup } from '../src/js/gsBackup.js';
import { gsIndexedDb } from '../src/js/gsIndexedDb.js';
import { gsSession } from '../src/js/gsSession.js';
import { gsStorage } from '../src/js/gsStorage.js';
import { gsUtils } from '../src/js/gsUtils.js';

let session;
let destination;

const tab = (url) => ({ url, title: url, pinned: false, groupId: -1 });

beforeEach(() => {
  chrome.storage.local._reset();
  session     = { windows: [{ id: 1, tabs: [tab('https://example.com/')] }], tabGroups: [] };
  destination = 'local';
  vi.spyOn(gsUtils, 'log').mockImplementation(() => {});
  vi.spyOn(gsUtils, 'error').mockImplementation(() => {});
  vi.spyOn(gsSession, 'getSessionId').mockResolvedValue('session');
  vi.spyOn(gsIndexedDb, 'fetchSessionBySessionId').mockImplementation(async () => structuredClone(session));
  vi.spyOn(gsStorage, 'getOption').mockImplementation(async (key) =>
    key === gsStorage.AUTO_BACKUP_DESTINATION ? destination : 10);
  chrome.permissions.contains = vi.fn().mockResolvedValue(true);
  let nextId = 1;
  chrome.downloads = {
    download: vi.fn(async () => nextId++),
    search  : vi.fn(async () => []),
    removeFile: vi.fn(async () => {}),
    erase   : vi.fn(async () => {}),
  };
  chrome.action = { setBadgeText: vi.fn(), setBadgeBackgroundColor: vi.fn() };
});

afterEach(() => {
  delete chrome.downloads;
  delete chrome.action;
  vi.restoreAllMocks();
});

// After days asleep, macOS dark wakes fire the backup alarm again and again (#596).
describe('scheduled backups of an unchanged session (#596)', () => {
  it('skips a scheduled backup when the session has not changed', async () => {
    await gsBackup.performBackup({ scheduled: true });
    await gsBackup.performBackup({ scheduled: true });
    await gsBackup.performBackup({ scheduled: true });
    expect(chrome.downloads.download).toHaveBeenCalledTimes(1);
  });

  it('backs up again once the session changes', async () => {
    await gsBackup.performBackup({ scheduled: true });
    session.windows[0].tabs.push(tab('https://example.org/'));
    await gsBackup.performBackup({ scheduled: true });
    expect(chrome.downloads.download).toHaveBeenCalledTimes(2);
  });

  it('always runs a backup that was asked for', async () => {
    await gsBackup.performBackup({ scheduled: true });
    await gsBackup.performBackup();
    expect(chrome.downloads.download).toHaveBeenCalledTimes(2);
  });

  it('tries again after a backup that failed', async () => {
    chrome.downloads.download.mockRejectedValueOnce(new Error('disk full'));
    await gsBackup.performBackup({ scheduled: true });
    await gsBackup.performBackup({ scheduled: true });
    expect(chrome.downloads.download).toHaveBeenCalledTimes(2);
  });

  it('does not count the same session saved to another destination', async () => {
    await gsBackup.performBackup({ scheduled: true });
    // As if that same session had last gone to Drive, before the switch back to local.
    const { tmsLastBackupDigest } = await chrome.storage.local.get('tmsLastBackupDigest');
    await chrome.storage.local.set({ tmsLastBackupDigest: tmsLastBackupDigest.replace(/^local:/, 'drive:') });
    await gsBackup.performBackup({ scheduled: true });
    expect(chrome.downloads.download).toHaveBeenCalledTimes(2);
  });
});
