import { openDB }    from './idb.js';
import { gsSession } from './gsSession.js';
import { gsUtils }   from './gsUtils.js';

'use strict';

export const gsIndexedDb = {
  DB_SERVER:   'tgs',
  // Bumped to 5 specifically to force upgrade() to actually run again for anyone who'd
  // already opened DB_VERSION 4 before the 'ts' index below existed on DB_LOG_ENTRIES —
  // IndexedDB only ever fires onupgradeneeded when the *requested* version is higher than
  // the database's current stored one, never merely different. Adding the index while
  // leaving DB_VERSION unchanged (the original assumption behind this upgrade()'s
  // transaction.objectStore() handling for already-existing stores) silently meant that
  // handling could never run for anyone already at 4: their on-disk database kept no 'ts'
  // index at all, and fetchLogEntries()'s index('ts') call failed outright, caught by its
  // own try/catch and returning an empty array — the live view showing "No entries" while
  // countLogEntries() (a plain store-level count, no index needed) kept climbing normally.
  DB_VERSION:  5,
  DB_PREVIEWS:             'gsPreviews',
  DB_SUSPENDED_TABINFO:    'gsSuspendedTabInfo',
  DB_FAVICON_META:         'gsFaviconMeta',
  DB_CURRENT_SESSIONS:     'gsCurrentSessions',
  DB_SAVED_SESSIONS:       'gsSavedSessions',
  DB_LOG_ENTRIES:          'gsLogEntries',
  DB_SESSION_PRE_UPGRADE_KEY: 'preUpgradeVersion',

  // Downloadable/copyable report window for the log-entries store (see gsUtils.js's
  // log-buffer section for what writes here).
  LOG_ENTRIES_MAX: 10000,
  LOG_TRIM_ALARM_NAME: 'tms-log-trim',

  // Share the opening promise, then retain the resolved connection.
  /** @type {Awaited<ReturnType<typeof openDB>> | ReturnType<typeof openDB> | null} */
  _db: null,

  getDb: async function() {
    if (gsIndexedDb._db) return gsIndexedDb._db;
    try {
      gsIndexedDb._db = openDB(gsIndexedDb.DB_SERVER, gsIndexedDb.DB_VERSION, {
        // transaction (the versionchange transaction idb.js's own upgrade() wrapper
        // already passes as its 4th argument) is what lets an *existing* store pick up a
        // newly-added index below — db.createObjectStore() only works for a store being
        // created in this same upgrade pass; an already-existing store's own object
        // needs transaction.objectStore(name) instead. Without this, a store shipped
        // once without a given index (e.g. DB_LOG_ENTRIES's 'ts' index, added after that
        // store's own DB_VERSION bump) could never pick it up for anyone who'd already
        // opened that version, even after a later version bump added the index here.
        upgrade(db, oldVersion, newVersion, transaction) {
          const stores = [
            { name: gsIndexedDb.DB_PREVIEWS,          indexes: ['url'] },
            { name: gsIndexedDb.DB_SUSPENDED_TABINFO, indexes: ['url'] },
            { name: gsIndexedDb.DB_FAVICON_META,      indexes: ['url'] },
            { name: gsIndexedDb.DB_CURRENT_SESSIONS,  indexes: ['sessionId'] },
            { name: gsIndexedDb.DB_SAVED_SESSIONS,    indexes: ['sessionId'] },
            // ts: insertion order (the autoIncrement 'id') doesn't match chronological
            // order once multiple contexts flush independently — a throttled context can
            // persist an older-ts batch after another context has already persisted
            // newer entries. fetchLogEntries()/trimLogEntries() below order and trim by
            // this index instead of by 'id', so "most recent" and "oldest to evict"
            // both mean what they say regardless of which context wrote what when.
            { name: gsIndexedDb.DB_LOG_ENTRIES,       indexes: ['ts'] },
          ];
          for (const { name, indexes } of stores) {
            const store = db.objectStoreNames.contains(name)
              ? transaction.objectStore(name)
              : db.createObjectStore(name, { keyPath: 'id', autoIncrement: true });
            for (const idx of indexes) {
              if (!store.indexNames.contains(idx)) store.createIndex(idx, idx);
            }
          }
        },
      });
      const db = await gsIndexedDb._db;
      gsIndexedDb._db = db;
      return db;
    }
    catch (error) {
      gsIndexedDb._db = null;
      throw error;
    }
  },

  // Replaces every row indexed under `url` in one of the url-indexed stores with `record`,
  // all inside one readwrite transaction (#520). The previous getAllKeysFromIndex() ->
  // delete() -> add() sequence ran each step in its own auto-committing transaction, so
  // two concurrent writers for the same url (duplicate tabs suspended together, or the
  // native and renderer preview paths overlapping) could both read the same stale key
  // list before either had added its row, and both add — leaving duplicate rows that
  // nothing ever removed. IndexedDB serialises readwrite transactions with overlapping
  // scope (across connections too, so across contexts), so here the second writer's read
  // only starts after the first writer's add has committed. Deleting *all* matching keys,
  // not just one, also cleans up any duplicates already left on disk by the old code the
  // next time that url is written. The deletes and add are issued from the read's own
  // .then() callback, which runs as a microtask of that request's success event, while
  // the transaction is still active — never await anything that isn't an IDB request of
  // this same transaction in between, or it auto-commits first. One Promise.all() over
  // the whole chain plus tx.done means a failure anywhere rejects to the caller (which
  // logs it) without leaving tx.done as an unhandled rejection.
  // A null/undefined url is refused outright: getAllKeys(undefined) matches *every* row,
  // so it would wipe the whole store in one committed transaction.
  // An asynchronous request failure aborts the transaction by itself, rolling back the
  // deletes. A *synchronous* throw (add() raising DataCloneError for a record that can't
  // be cloned, or DataError) doesn't, so the deletes already issued would commit and leave
  // the url with no row at all — hence the explicit abort, swallowing the InvalidStateError
  // abort() throws when the transaction is already aborting so it can't mask the original
  // error, and marking the requests already issued as handled, since the abort rejects
  // each of them with an AbortError nothing else is waiting on.
  async _replaceByUrl(storeName, url, record) {
    if (url === null || url === undefined) {
      throw new Error(`_replaceByUrl(${storeName}): url not set.`);
    }
    const db = await gsIndexedDb.getDb();
    const tx = db.transaction(storeName, 'readwrite');
    await Promise.all([
      tx.store.index('url').getAllKeys(url).then((existingKeys) => {
        const requests = [];
        try {
          for (const key of existingKeys) requests.push(tx.store.delete(key));
          requests.push(tx.store.add(record));
        }
        catch (e) {
          requests.forEach((request) => request.catch(() => {}));
          try {
            tx.abort();
          }
          catch {
            // Already aborting or finished: the original error below is the one to report.
          }
          throw e;
        }
        return Promise.all(requests);
      }),
      tx.done,
    ]);
  },

  // Newest row for the url, walking the index backward like fetchTabInfo() and
  // fetchFaviconMeta() below. getFromIndex() returned the *oldest* one (rows sharing an
  // index key are ordered by primary key), so installs still holding duplicate rows from
  // before #520 kept being served a stale preview until that url was next written. The
  // explicit null check matters more here than it did with getFromIndex(), which threw on
  // an undefined key: openCursor(undefined) matches every row, so it would hand back some
  // other page's preview instead.
  fetchPreviewImage: async function(tabUrl) {
    if (tabUrl === null || tabUrl === undefined) return null;
    try {
      const db = await gsIndexedDb.getDb();
      const index = db.transaction(gsIndexedDb.DB_PREVIEWS).store.index('url');
      const cursor = await index.openCursor(tabUrl, 'prev');
      return cursor?.value ?? null;
    } catch (e) {
      gsUtils.error('gsIndexedDb', e);
    }
    return null;
  },

  addPreviewImage: async function(tabUrl, previewUrl) {
    try {
      await gsIndexedDb._replaceByUrl(gsIndexedDb.DB_PREVIEWS, tabUrl, { url: tabUrl, img: previewUrl });
    } catch (e) {
      gsUtils.error('gsIndexedDb', e);
    }
  },

  addSuspendedTabInfo: async function(tabProperties) {
    try {
      if (!tabProperties.url) {
        gsUtils.error('gsIndexedDb', 'tabProperties.url not set.');
        return;
      }
      await gsIndexedDb._replaceByUrl(gsIndexedDb.DB_SUSPENDED_TABINFO, tabProperties.url, tabProperties);
    } catch (e) {
      gsUtils.error('gsIndexedDb', e);
    }
  },

  fetchTabInfo: async function(tabUrl) {
    try {
      const db = await gsIndexedDb.getDb();
      const index = db.transaction(gsIndexedDb.DB_SUSPENDED_TABINFO).store.index('url');
      const cursor = await index.openCursor(tabUrl, 'prev');
      const tabInfo = cursor?.value;
      if (tabInfo) {
        tabInfo.favIconUrl = tabInfo.favIconUrl || tabInfo.favicon;
        delete tabInfo.favicon;
        return tabInfo;
      }
    } catch (e) {
      gsUtils.error('gsIndexedDb', e);
    }
    return null;
  },

  addFaviconMeta: async function(url, faviconMeta) {
    try {
      if (!url) {
        gsUtils.error('gsIndexedDb', 'url not set.');
        return;
      }
      if (!faviconMeta) {
        gsUtils.error('gsIndexedDb', 'faviconMeta not set.');
        return;
      }
      // A row read back from this store (the root-hostname fallback of gsFavicon saves
      // one under the page url) carries the id the store gave it. The store assigns its
      // own: kept, add() collides with the row it came from and the write fails (#549).
      const faviconMetaWithUrl = Object.assign({}, faviconMeta, { url });
      delete faviconMetaWithUrl.id;
      await gsIndexedDb._replaceByUrl(gsIndexedDb.DB_FAVICON_META, url, faviconMetaWithUrl);
    } catch (e) {
      gsUtils.error('gsIndexedDb', e);
    }
  },

  fetchFaviconMeta: async function(url) {
    try {
      const db = await gsIndexedDb.getDb();
      const index = db.transaction(gsIndexedDb.DB_FAVICON_META).store.index('url');
      const cursor = await index.openCursor(url, 'prev');
      return cursor?.value ?? null;
    } catch (e) {
      gsUtils.error('gsIndexedDb', e);
    }
    return null;
  },

  clearFaviconMeta: async function() {
    const db = await gsIndexedDb.getDb();
    await db.clear(gsIndexedDb.DB_FAVICON_META);
  },

  // Every context (every suspended tab included) writes its own logged entries directly
  // here — unlike the chrome.storage.local-backed buffer this replaced, which had to funnel
  // every write through the service worker as the sole writer of one shared JSON blob per
  // key. IndexedDB gives each entry its own record (this store's usual keyPath/autoIncrement
  // pattern) rather than one big read-modify-write blob, so concurrent writers from
  // different contexts never race each other the way two overlapping reads of the same
  // blob could. Critically, an IndexedDB write here also never reaches chrome.storage's own
  // onChanged listeners — those fire in *every* context with any listener registered
  // (e.g. suspended.js's, present in every suspended tab), delivering a full copy of
  // whatever changed regardless of whether that context's callback cares. A live crash
  // dump confirmed this was the actual OOM mechanism: dozens of near-duplicate multi-MB
  // JSON-stringified copies of the old chrome.storage.local-backed buffer, retained across
  // every one of dozens of suspended tabs sharing one renderer process, each one a side
  // effect of Chrome constructing that broadcast payload for a context that never asked
  // for it.
  // Deliberately does not catch-and-report like every other method in this file: a
  // failure logged via gsUtils.error() would itself append a new pending log entry and
  // immediately trigger another flush attempt (error() calls _flushNow() unconditionally)
  // — if the underlying failure persists (IndexedDB genuinely unavailable, a quota error),
  // that new entry fails to persist too, logs its own error, and triggers yet another
  // flush, a tight loop with no natural end. Letting this reject instead lets
  // gsUtils.js's own _flushNowCore() catch it, requeue the batch, and retry on its normal
  // 1.5s schedule, without ever routing the failure back through the pipe that just failed.
  // One readwrite transaction for the whole batch, not a sequential db.add() per entry:
  // if a later entry in a large batch fails (e.g. approaching a storage quota), the
  // per-entry version would still have already committed every earlier one in its own
  // separate transaction — the batch as a whole still reads as failed to the caller
  // (addLogEntries() rejects either way), which requeues the *entire* batch, so those
  // already-committed entries would get duplicated on retry, compounding whatever made
  // the batch fail in the first place instead of ever letting it succeed. One shared
  // transaction rolls every add() in this call back together on any single failure.
  addLogEntries: async function(entries) {
    if (!entries || entries.length === 0) return;
    const db = await gsIndexedDb.getDb();
    const tx = db.transaction(gsIndexedDb.DB_LOG_ENTRIES, 'readwrite');
    await Promise.all([
      ...entries.map((entry) => tx.store.add(entry)),
      tx.done,
    ]);
  },

  // Most-recent `limit` entries, oldest first — a cursor walking the 'ts' index backward
  // from the end, not getAll() + slice(), so this doesn't have to read the entire store
  // just to keep the live debug view's most recent window. Ordered by 'ts', not by
  // insertion order (the autoIncrement primary key): multiple contexts flush
  // independently, so a throttled context's older-ts batch can land (and get higher
  // primary keys) after another context's newer entries — walking by primary key order
  // would then show those stale entries as the "most recent" instead of what actually
  // happened last.
  fetchLogEntries: async function(limit) {
    const results = [];
    try {
      const db = await gsIndexedDb.getDb();
      const tx = db.transaction(gsIndexedDb.DB_LOG_ENTRIES, 'readonly');
      let cursor = await tx.store.index('ts').openCursor(null, 'prev');
      while (cursor && results.length < limit) {
        results.push(cursor.value);
        cursor = await cursor.continue();
      }
      await tx.done;
    } catch (e) {
      gsUtils.error('gsIndexedDb', e);
    }
    return results.reverse();
  },

  // Cheap total count, e.g. for a UI counter that doesn't need the actual entries.
  countLogEntries: async function() {
    try {
      const db = await gsIndexedDb.getDb();
      return await db.count(gsIndexedDb.DB_LOG_ENTRIES);
    } catch (e) {
      gsUtils.error('gsIndexedDb', e);
      return 0;
    }
  },

  // Every entry, oldest first by 'ts' (not insertion order — see fetchLogEntries() above
  // for why those can differ), for the downloadable/copyable report. A plain getAll() on
  // the primary store plus an in-memory sort, not getAllFromIndex('ts') — reading the
  // *whole* store (up to LOG_ENTRIES_MAX, 10,000 entries) through the secondary 'ts'
  // index meant walking that index's own B-tree one entry at a time, real, noticeably
  // slower than before (confirmed live: "Download report" taking far longer than it used
  // to) compared to a single bulk primary-store read. Sorting the already-in-memory
  // result by 'ts' in JS afterward is comparatively cheap — a few thousand small objects
  // is a fast sort — and gives the exact same ordering guarantee.
  fetchAllLogEntries: async function() {
    try {
      const db = await gsIndexedDb.getDb();
      const entries = await db.getAll(gsIndexedDb.DB_LOG_ENTRIES);
      entries.sort((a, b) => (a.ts < b.ts ? -1 : a.ts > b.ts ? 1 : 0));
      return entries;
    } catch (e) {
      gsUtils.error('gsIndexedDb', e);
      return [];
    }
  },

  // Same shape as trimDbItems() below for the other stores — deletes the oldest entries
  // once the store grows past maxCount, keeping only the most recent window. Oldest by
  // 'ts', not by primary key: getAllKeysFromIndex() returns primary keys ordered by the
  // *index's* key order, so this deletes what's actually chronologically oldest instead
  // of risking evicting a newer entry that simply landed with a lower autoIncrement id.
  trimLogEntries: async function(maxCount) {
    try {
      const db = await gsIndexedDb.getDb();
      // background.js calls this on every service worker init, not just from the
      // periodic alarm — a cheap count() first means every one of those routine
      // restarts pays only for that (an index-backed count, not a materialized key
      // list) once the store is already within its cap, instead of always paying for
      // the full getAllKeysFromIndex() scan below regardless of whether anything
      // actually needs trimming.
      const count = await db.count(gsIndexedDb.DB_LOG_ENTRIES);
      if (count <= maxCount) return;
      const keys = await db.getAllKeysFromIndex(gsIndexedDb.DB_LOG_ENTRIES, 'ts');
      if (keys.length > maxCount) {
        const tx = db.transaction(gsIndexedDb.DB_LOG_ENTRIES, 'readwrite');
        await Promise.all([
          ...keys.slice(0, keys.length - maxCount).map(key => tx.store.delete(key)),
          tx.done,
        ]);
      }
    } catch (e) {
      gsUtils.error('gsIndexedDb', e);
    }
  },

  // Called once from background.js's own init (the service worker, alarms only ever
  // fire there) rather than triggered from the log-flush path itself: every context
  // flushing to this store (every suspended tab included) has its own gsUtils.js module
  // instance, so a per-context throttle there still meant dozens of pages could each
  // independently decide "trim needed" on their own first flush after a restore burst,
  // producing dozens of concurrent 10,000-key scans and delete transactions — a real
  // CPU/IndexedDB-contention burst in the exact path meant to prevent one. A single
  // periodic alarm decouples trimming entirely from how often, or from where, entries
  // get logged.
  //
  // chrome.alarms.create() with only periodInMinutes (no when/delayInMinutes) fires its
  // *first* time periodInMinutes after the call, not immediately — and calling create()
  // again with the same name doesn't merely no-op, it replaces the alarm outright,
  // restarting that countdown from scratch. MV3 service workers restart routinely (an
  // idle timeout well under 5 minutes, any new event), and this function runs on every
  // one of those restarts — confirmed live via a report showing 12,721 stored entries,
  // well past the 10,000 cap, meaning the alarm had in practice never once fired.
  // chrome.alarms themselves persist independently of the service worker's own lifetime
  // once actually created, so checking for an existing alarm first (rather than always
  // recreating) is enough: the schedule set on first creation keeps firing on its own
  // regardless of how often the service worker restarts afterward.
  syncLogTrimAlarm: async function() {
    if (typeof chrome === 'undefined' || !chrome.alarms) return;
    const existing = await chrome.alarms.get(gsIndexedDb.LOG_TRIM_ALARM_NAME);
    if (existing) return;
    chrome.alarms.create(gsIndexedDb.LOG_TRIM_ALARM_NAME, { periodInMinutes: 5 });
  },

  // Returns whether the clear actually succeeded — debug.js's "Clear log" button checks
  // this via gsUtils.clearLogBuffer()'s own return value to show "clear failed" rather
  // than silently reporting success while every persisted record is still there.
  clearLogEntries: async function() {
    try {
      const db = await gsIndexedDb.getDb();
      await db.clear(gsIndexedDb.DB_LOG_ENTRIES);
      return true;
    } catch (e) {
      gsUtils.error('gsIndexedDb', e);
      return false;
    }
  },

  updateSession: async function(session) {
    try {
      const db = await gsIndexedDb.getDb();
      const tableName = session.sessionId.indexOf('_') === 0
        ? gsIndexedDb.DB_SAVED_SESSIONS
        : gsIndexedDb.DB_CURRENT_SESSIONS;

      const matchingSession = await gsIndexedDb.fetchSessionBySessionId(session.sessionId);
      if (matchingSession) {
        gsUtils.log('gsIndexedDb', 'Updating existing session: ' + session.sessionId);
        session.id   = matchingSession.id;
        session.date = new Date().toISOString();
        await db.put(tableName, session);
      } else {
        gsUtils.log('gsIndexedDb', 'Creating new session: ' + session.sessionId);
        await db.add(tableName, session);
      }
    } catch (e) {
      gsUtils.error('gsIndexedDb', e);
    }
  },

  fetchCurrentSessions: async function() {
    let results;
    try {
      const db = await gsIndexedDb.getDb();
      results = (await db.getAll(gsIndexedDb.DB_CURRENT_SESSIONS)).reverse();
    } catch (e) {
      gsUtils.error('gsIndexedDb', e);
      results = [];
    }
    return results;
  },

  fetchSessionBySessionId: async function(sessionId) {
    let results;
    try {
      const db = await gsIndexedDb.getDb();
      const tableName = sessionId.indexOf('_') === 0
        ? gsIndexedDb.DB_SAVED_SESSIONS
        : gsIndexedDb.DB_CURRENT_SESSIONS;
      results = (await db.getAllFromIndex(tableName, 'sessionId', sessionId)).reverse();

      if (results.length > 1) {
        gsUtils.warning('gsIndexedDb', 'Duplicate sessions found for sessionId: ' + sessionId + '! Removing older ones..');
        for (const session of results.slice(1)) {
          await db.delete(tableName, session.id);
        }
      }
    } catch (e) {
      gsUtils.error('gsIndexedDb', e);
    }
    if (results && results.length > 0) {
      return results[0];
    }
    return null;
  },

  createOrUpdateSessionRestorePoint: async function(session, version) {
    const existingSessionRestorePoint = await gsIndexedDb.fetchSessionRestorePoint(version);
    if (existingSessionRestorePoint) {
      existingSessionRestorePoint.windows = session.windows;
      await gsIndexedDb.updateSession(existingSessionRestorePoint);
      gsUtils.log('gsIndexedDb', 'Updated automatic session restore point');
    } else {
      session.name = gsUtils.getMessage('js_session_save_point') + version;
      session[gsIndexedDb.DB_SESSION_PRE_UPGRADE_KEY] = version;
      await gsIndexedDb.addToSavedSessions(session);
      gsUtils.log('gsIndexedDb', 'Created automatic session restore point');
    }
    const newSessionRestorePoint = await gsIndexedDb.fetchSessionRestorePoint(version);
    gsUtils.log('gsIndexedDb', 'New session restore point:', newSessionRestorePoint);
    return newSessionRestorePoint || null;
  },

  fetchSessionRestorePoint: async function(versionValue) {
    let results;
    try {
      const db = await gsIndexedDb.getDb();
      const all = await db.getAll(gsIndexedDb.DB_SAVED_SESSIONS);
      results = all.filter(r => r[gsIndexedDb.DB_SESSION_PRE_UPGRADE_KEY] === versionValue);
    } catch (e) {
      gsUtils.error('gsIndexedDb', e);
    }
    if (results && results.length > 0) {
      return results[0];
    }
    return null;
  },

  fetchLastSession: async () => {
    let results;
    try {
      const db = await gsIndexedDb.getDb();
      results = (await db.getAll(gsIndexedDb.DB_CURRENT_SESSIONS)).reverse();
    } catch (e) {
      gsUtils.error('gsIndexedDb', e);
    }
    if (results && results.length > 0) {
      const currentSessionId = await gsSession.getSessionId();
      return results.find(o => o.sessionId !== currentSessionId);
    }
    return null;
  },

  fetchSavedSessions: async function() {
    let results;
    try {
      const db = await gsIndexedDb.getDb();
      results = await db.getAll(gsIndexedDb.DB_SAVED_SESSIONS);
    } catch (e) {
      gsUtils.error('gsIndexedDb', e);
      results = [];
    }
    return results;
  },

  addToSavedSessions: async function(session) {
    if (session.sessionId.indexOf('_') < 0) {
      session.sessionId = '_' + gsUtils.generateHashCode(session.name);
    }
    delete session.id;
    await gsIndexedDb.updateSession(session);
  },

  // For testing only!
  clearGsDatabase: async function() {
    try {
      const db = await gsIndexedDb.getDb();
      await db.clear(gsIndexedDb.DB_CURRENT_SESSIONS);
      await db.clear(gsIndexedDb.DB_SAVED_SESSIONS);
    } catch (e) {
      gsUtils.error('gsIndexedDb', e);
    }
  },

  removeTabFromSessionHistory: async function(sessionId, windowId, tabId) {
    const session = await gsIndexedDb.fetchSessionBySessionId(sessionId);
    if (!session) return null;
    session.windows.some(function(curWindow, windowIndex) {
      const matched = curWindow.tabs.some(function(curTab, tabIndex) {
        if (curTab.id == tabId || curTab.url == tabId) {
          curWindow.tabs.splice(tabIndex, 1);
          return true;
        }
      });
      if (matched) {
        if (curWindow.tabs.length === 0) {
          session.windows.splice(windowIndex, 1);
        }
        return true;
      }
    });

    if (session.windows.length > 0) {
      await gsIndexedDb.updateSession(session);
    } else {
      await gsIndexedDb.removeSessionFromHistory(sessionId);
    }
    return await gsIndexedDb.fetchSessionBySessionId(sessionId);
  },

  removeSessionFromHistory: async function(sessionId) {
    const tableName = sessionId.indexOf('_') === 0
      ? gsIndexedDb.DB_SAVED_SESSIONS
      : gsIndexedDb.DB_CURRENT_SESSIONS;

    try {
      const db = await gsIndexedDb.getDb();
      const results = await db.getAllFromIndex(tableName, 'sessionId', sessionId);
      if (results.length > 0) {
        await db.delete(tableName, results[0].id);
      }
    } catch (e) {
      gsUtils.error('gsIndexedDb', e);
    }
  },

  // maxHistories: how many recent sessions to keep. The caller reads it from the settings
  // (gsStorage.getRecentSessionsMax(), #587), which keeps gsStorage out of this module.
  trimDbItems: async function(maxHistories = 5) {
    const maxTabItems = 1000;

    try {
      const db = await gsIndexedDb.getDb();

      const limits = [
        [gsIndexedDb.DB_SUSPENDED_TABINFO, maxTabItems],
        [gsIndexedDb.DB_FAVICON_META, Math.floor(maxTabItems * 1.3)],
        [gsIndexedDb.DB_PREVIEWS, maxTabItems],
        [gsIndexedDb.DB_CURRENT_SESSIONS, maxHistories],
      ];
      for (const [tableName, maxCount] of limits) {
        const keys = await db.getAllKeys(tableName);
        if (keys.length > maxCount) {
          const tx = db.transaction(tableName, 'readwrite');
          await Promise.all([
            ...keys.slice(0, keys.length - maxCount).map(key => tx.store.delete(key)),
            tx.done,
          ]);
        }
      }
    } catch (e) {
      gsUtils.error('gsIndexedDb', e);
    }
  },

  /**
   * MIGRATIONS
   */

  performMigration: async function(oldVersion) {
    try {
      // 2025: v8.1.0: Migration if-blocks have been removed, but preserved here as examples if needed in the future
    }
    catch (e) {
      gsUtils.error('gsIndexedDb', e);
    }
  },
};
