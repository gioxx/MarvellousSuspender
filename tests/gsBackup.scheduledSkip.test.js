import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { gsBackup } from '../src/js/gsBackup.js';
import { gsIndexedDb } from '../src/js/gsIndexedDb.js';
import { gsSession } from '../src/js/gsSession.js';
import { gsStorage } from '../src/js/gsStorage.js';
import { gsUtils } from '../src/js/gsUtils.js';

let session;
let downloadState;

const tab = (url) => ({ url, title: url, pinned: false, groupId: -1 });

beforeEach(() => {
  chrome.storage.local._reset();
  session       = { windows: [{ id: 1, tabs: [tab('https://example.com/')] }], tabGroups: [] };
  downloadState = new Map();
  vi.spyOn(gsUtils, 'log').mockImplementation(() => {});
  vi.spyOn(gsUtils, 'error').mockImplementation(() => {});
  vi.spyOn(gsSession, 'getSessionId').mockResolvedValue('session');
  vi.spyOn(gsIndexedDb, 'fetchSessionBySessionId').mockImplementation(async () => structuredClone(session));
  vi.spyOn(gsStorage, 'getOption').mockImplementation(async (key) =>
    key === gsStorage.AUTO_BACKUP_DESTINATION ? 'local' : 10);
  chrome.permissions.contains = vi.fn().mockResolvedValue(true);
  let nextId = 1;
  chrome.downloads = {
    download  : vi.fn(async () => {
      const id = nextId++;
      downloadState.set(id, 'complete');
      return id;
    }),
    search    : vi.fn(async ({ id }) => (id === undefined
      ? []
      : downloadState.has(id) ? [{ id, state: downloadState.get(id) }] : [])),
    removeFile: vi.fn(async () => {}),
    erase     : vi.fn(async () => {}),
  };
  chrome.action = { setBadgeText: vi.fn(), setBadgeBackgroundColor: vi.fn() };
});

afterEach(() => {
  delete chrome.downloads;
  delete chrome.action;
  vi.restoreAllMocks();
});

const scheduled = () => gsBackup.performBackup({ scheduled: true });

// After days asleep, macOS dark wakes fire the backup alarm again and again (#596).
describe('scheduled backups of an unchanged session (#596)', () => {
  it('skips a scheduled backup when the session has not changed', async () => {
    await scheduled();
    await scheduled();
    await scheduled();
    expect(chrome.downloads.download).toHaveBeenCalledTimes(1);
  });

  it('backs up again once the session changes', async () => {
    await scheduled();
    session.windows[0].tabs.push(tab('https://example.org/'));
    await scheduled();
    expect(chrome.downloads.download).toHaveBeenCalledTimes(2);
  });

  it('always runs a backup that was asked for', async () => {
    await scheduled();
    await gsBackup.performBackup();
    expect(chrome.downloads.download).toHaveBeenCalledTimes(2);
  });

  it('tries again after a download that could not start', async () => {
    chrome.downloads.download.mockRejectedValueOnce(new Error('disk full'));
    await scheduled();
    await scheduled();
    expect(chrome.downloads.download).toHaveBeenCalledTimes(2);
  });

  it('tries again after a download that started but did not complete', async () => {
    await scheduled();
    downloadState.set(1, 'interrupted');
    await scheduled();
    expect(chrome.downloads.download).toHaveBeenCalledTimes(2);
  });

  it('does not start another while the last one still waits on its save dialog', async () => {
    await scheduled();
    downloadState.set(1, 'in_progress');
    await scheduled();
    expect(chrome.downloads.download).toHaveBeenCalledTimes(1);
  });

  it('tries again when the last backup file is known to be gone', async () => {
    await scheduled();
    chrome.downloads.search.mockImplementation(async ({ id }) =>
      (id === undefined ? [] : [{ id, state: 'complete', exists: false }]));
    await scheduled();
    expect(chrome.downloads.download).toHaveBeenCalledTimes(2);
  });

  it('tries again when the last download is no longer in the history', async () => {
    await scheduled();
    downloadState.clear();
    await scheduled();
    expect(chrome.downloads.download).toHaveBeenCalledTimes(2);
  });

  it('does not count the same session saved to another destination', async () => {
    await scheduled();
    const { tmsLastBackup } = await chrome.storage.local.get('tmsLastBackup');
    await chrome.storage.local.set({
      tmsLastBackup: { digest: tmsLastBackup.digest.replace(/^local:/, 'drive:'), downloadId: null },
    });
    await scheduled();
    expect(chrome.downloads.download).toHaveBeenCalledTimes(2);
  });

  it('forgets the last backup when a Drive backup is deleted by hand', async () => {
    await chrome.storage.local.set({ tmsLastBackup: { digest: 'drive:x', downloadId: null } });
    chrome.identity = { getAuthToken: vi.fn((_options, cb) => cb('token')) };
    vi.stubGlobal('fetch', vi.fn(async () => ({ ok: true, status: 204 })));
    await gsBackup.deleteDriveBackup('file-id');
    vi.unstubAllGlobals();
    delete chrome.identity;
    expect(await chrome.storage.local.get('tmsLastBackup')).toEqual({});
  });

  it('forgets the last backup when Drive is disconnected', async () => {
    await scheduled();
    chrome.identity = { removeCachedAuthToken: vi.fn() };
    await gsBackup.revokeAuthToken();
    delete chrome.identity;
    expect(await chrome.storage.local.get('tmsLastBackup')).toEqual({});
  });
});
