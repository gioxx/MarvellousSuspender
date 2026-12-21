// @ts-check
import  { gsChrome }              from './gsChrome.js';
import  { gsFavicon }             from './gsFavicon.js';
import  { gsIndexedDb }           from './gsIndexedDb.js';
import  { gsMascot }              from './gsMascot.js';
import  { gsMessages }            from './gsMessages.js';
import  { gsSession }             from './gsSession.js';
import  { gsStorage }             from './gsStorage.js';
import  { gsTabDiscardManager }   from './gsTabDiscardManager.js';
import  { gsTabSuspendManager }   from './gsTabSuspendManager.js';
import  { tgs }                   from './tgs.js';

'use strict';

let _localeMessages = null;

// The only tags a locale message may use. Anything else in it is shown as text.
const LOCALISED_TAGS = ['b', 'br', 'em', 'i', 'strong'];
// Elements whose text is read only from their own text nodes, like the tab label of a
// <title>: they get the text of the message, without its tags.
const TEXT_ONLY_ELEMENTS = ['title'];
const LOCALISED_TAG_OR_NEWLINE = /<(\/?)([a-z]+)(?:[\s/][^<>]*)?>|\n/gi;

// ── Log buffer ────────────────────────────────────────────────────────────────
// Persisted in IndexedDB (gsIndexedDb.js's DB_LOG_ENTRIES store), one record per entry,
// not one shared chrome.storage.local blob. Every context (every suspended tab included)
// flushes its own pending entries directly there instead of funneling through the service
// worker as the sole writer — IndexedDB gives each entry its own record, so concurrent
// writers from different contexts never race the way two overlapping reads of one shared
// blob could, and unlike chrome.storage.local, a write here never fires
// chrome.storage.onChanged in every other context that happens to have any listener
// registered for that storage area.
//
// That broadcast was the actual mechanism behind a live, reproducible OOM crash under the
// previous chrome.storage.local design: Crashpad's local minidump (v8-oom-lo-space-size,
// V8's large-object space, not external/malloc memory) showed dozens of near-duplicate
// multi-MB JSON-stringified copies of the old buffer alive at once in a single renderer
// process, one per suspended tab sharing it (Chrome puts every same-origin extension page
// in one process) — each copy a side effect of Chrome delivering the full oldValue/newValue
// of every chrome.storage.local.set() touching those keys to every context with an
// onChanged listener registered for that area (e.g. suspended.js's, present in every
// suspended tab, for an entirely unrelated setting), regardless of whether that listener's
// own callback body cared about the keys that changed. The crash recurred at the same
// ~3.7-4GB ceiling independent of how many suspended tabs happened to be open (28 in one
// crash, 48-49 in two others), ruling out a simple "N tabs × one favicon each" explanation
// and pointing at something whose cost scales with how often the buffer is *written*, not
// with tab count directly. IndexedDB writes have no equivalent cross-context broadcast.
//
// Known, accepted limitation — incognito and regular-profile logs no longer share one
// view: manifest.json declares "incognito": "split", so a regular window and an
// incognito one run fully separate extension instances, each with their own service
// worker. chrome.storage.local is *not* partitioned by that split (both instances read
// and wrote the same buffer under the old design), but IndexedDB is — each partition gets
// its own separate on-disk database, invisible to the other. A regular debug.html session
// can no longer see what happened in an incognito window (and clearing one buffer doesn't
// touch the other's), a real behaviour change from before. Bridging the two isn't
// practical without reintroducing some form of cross-context broadcast — the exact
// mechanism this migration exists to eliminate — so this is accepted as-is rather than
// worked around; if incognito log visibility genuinely matters for a specific report,
// the debug page needs to be opened from an incognito window to read that partition's own
// entries.
let   _flushTimer = null;
// Entries logged in this context since its last successful flush, not yet confirmed
// persisted.
const _pendingEntries = [];

// Guards against the exact race clearLogBuffer()'s own comment describes: another
// context's _pendingEntries, captured just before a Clear but not yet flushed, landing
// in IndexedDB right after db.clear() runs and making pre-clear entries reappear. Every
// flush re-reads this cutoff (small, single-key chrome.storage.local write — not the
// large shared blob whose broadcast caused the OOM crash documented above; a tiny
// timestamp fired to every context's onChanged listener is negligible) and drops any
// entry whose own ts predates it, so a straggler batch from before the clear can never
// commit after it regardless of flush timing across contexts.
const CLEARED_AT_KEY = 'gsLogClearedAt';
// Bounds _pendingEntries against unbounded growth: if IndexedDB stays unavailable while
// captureLogs is on, every failed flush requeues its batch and every new log call keeps
// appending more, with nothing else ever shrinking the array — heavy logging in that state
// can otherwise grow this without limit until Chrome kills the page/worker for memory
// pressure. Oldest entries are dropped first, since the whole point of captureLogs is
// capturing what's happening *now*.
const _PENDING_ENTRIES_MAX = 5000;
function _capPendingEntries() {
  if (_pendingEntries.length > _PENDING_ENTRIES_MAX) {
    _pendingEntries.splice(0, _pendingEntries.length - _PENDING_ENTRIES_MAX);
  }
}

// Actions meant only for the service worker (or another internal recipient), sent via
// a bare chrome.runtime.sendMessage() with no tabId — which Chrome delivers to every
// listening extension page, not just the intended one. Every page's own
// messageRequestListener already has to tolerate that and ignore what it doesn't own;
// checking this set lets a page skip logging entirely for anything in it, rather than
// logging "ignoring unhandled message" (itself a log call) for a high-frequency action.
const INTERNAL_MESSAGE_ACTIONS = new Set(['clearLogs', 'checkTabResponsiveness']);

// Cheap djb2-style hash so two favicons of similar length still show up as distinct in
// the log (a bare length like "[data URL, 812 chars]" can't tell "same icon" from
// "different icon, same size"), without hashing the full multi-KB string char-by-char.
function _shortHash(str) {
  let h = 5381;
  const step = Math.max(1, Math.floor(str.length / 200)); // sample at most ~200 chars
  for (let i = 0; i < str.length; i += step) {
    h = ((h << 5) + h + str.charCodeAt(i)) | 0;
  }
  return (h >>> 0).toString(36);
}

// Tab objects logged wholesale (e.g. gsTabCheckManager's "Updated tab" dumps) carry
// favIconUrl as a base64 data: URL, often several KB of text per entry. Replacing it
// with a length+hash fingerprint here keeps every log call site favicon-safe without
// having to remember to redact it at each one, stops a handful of tab dumps from
// evicting most of the 500-entry buffer, and still lets "did the favicon change between
// these two log lines" be answered by comparing fingerprints, useful when a reporter's
// complaint is specifically about favicon behaviour.
function _redactDataUrls(key, value) {
  if (typeof value === 'string' && value.startsWith('data:') && value.length > 100) {
    return `[data URL, ${value.length} chars, #${_shortHash(value)}]`;
  }
  return value;
}

function _serialize(v) {
  if (v === null || v === undefined) return String(v);
  if (typeof v === 'string') return v;
  try { return JSON.stringify(v, _redactDataUrls); }
  catch { return String(v); }
}

// Bounds a single entry's own footprint, independent of _capPendingEntries()'s count cap:
// that cap only limits how many entries can pile up, not how large any one of them is —
// a call site that happens to log a huge string or object (not a data: URL, so
// _redactDataUrls() above doesn't catch it) repeatedly could still push a lot of memory
// through even a handful of entries. Long messages are truncated rather than dropped, so
// the log line itself (and its source/level) still shows up in a report.
const _LOG_MSG_MAX_CHARS = 4000;

function _appendEntry(level, src, parts) {
  let msg = parts.map(_serialize).join(' ');
  if (msg.length > _LOG_MSG_MAX_CHARS) {
    msg = `${msg.slice(0, _LOG_MSG_MAX_CHARS)}… [truncated, ${msg.length} chars total]`;
  }
  const entry = {
    ts    : new Date().toISOString(),
    level,
    src   : String(src),
    msg,
  };
  _pendingEntries.push(entry);
  _capPendingEntries();
}

// error() calls _flushNow() immediately, bypassing _scheduleFlush()'s "only one timer
// pending" guard, so an error-triggered flush can start while a scheduled one is still
// in flight. Without serializing them, two overlapping flushes' requeue-on-failure steps
// could complete in either order — a later completion's unshift() always lands at the
// front regardless of which batch is actually older, so _capPendingEntries() (which
// assumes the front is the oldest entries) could then trim the wrong, more recent half.
// Chaining every call through one promise guarantees each flush's requeue (if any) fully
// lands before the next one starts.
let _flushChain = Promise.resolve();
function _flushNow() {
  _flushChain = _flushChain.then(_flushNowCore);
  return _flushChain;
}

async function _flushNowCore() {
  if (_flushTimer) { clearTimeout(_flushTimer); _flushTimer = null; }
  if (_pendingEntries.length === 0) return;
  // Grab-and-clear rather than read-then-clear, so entries logged while this flush is
  // still in flight stay queued for the next one instead of being dropped.
  const toPersist = _pendingEntries.splice(0, _pendingEntries.length);
  if (typeof chrome === 'undefined' || !chrome.storage) return; // no persistence surface here
  try {
    // Re-read on every flush rather than caching: this context's own last clear (or
    // another context's, since the key is shared) may have happened after this batch's
    // entries were logged but before this flush ran.
    let clearedAt = 0;
    try {
      const stored = await chrome.storage.local.get(CLEARED_AT_KEY);
      clearedAt = stored[CLEARED_AT_KEY] || 0;
    } catch { /* treat as no clear on record */ }
    const filtered = clearedAt
      ? toPersist.filter(entry => new Date(entry.ts).getTime() > clearedAt)
      : toPersist;
    // Trimming the store back down to its cap is deliberately not triggered from here —
    // every context (every suspended tab included) flushing to this store has its own
    // module instance of this file, so a per-context throttle still meant dozens of pages
    // could each independently decide "trim needed" on their own first flush after a
    // restore burst, producing dozens of concurrent 10,000-key scans and delete
    // transactions of its own. gsIndexedDb.js's syncLogTrimAlarm() (called once from
    // background.js's own init) runs it on a single periodic chrome.alarms schedule
    // instead, decoupled entirely from how often, or from where, entries get logged.
    await gsIndexedDb.addLogEntries(filtered);
  }
  catch {
    // IndexedDB unavailable or a transaction failure — requeue and retry on the next
    // scheduled flush rather than discarding captured diagnostic history.
    _pendingEntries.unshift(...toPersist);
    _capPendingEntries();
    _scheduleFlush();
  }
}

function _scheduleFlush() {
  if (_flushTimer) return;
  _flushTimer = setTimeout(_flushNow, 1500);
}
// ─────────────────────────────────────────────────────────────────────────────

// Largest delay setTimeout() honours; anything above it fires at once.
const MAX_TIMER_DELAY_MS = 2 ** 31 - 1;

export const gsUtils = {
  INTERNAL_MESSAGE_ACTIONS,
  STATUS_NORMAL         : 'normal',
  STATUS_LOADING        : 'loading',
  STATUS_SPECIAL        : 'special',
  STATUS_BLOCKED_FILE   : 'blockedFile',
  STATUS_SUSPENDED      : 'suspended',
  STATUS_DISCARDED      : 'discarded',
  STATUS_NEVER          : 'never',
  STATUS_FORMINPUT      : 'formInput',
  STATUS_AUDIBLE        : 'audible',
  STATUS_ACTIVE         : 'active',
  STATUS_TEMPWHITELIST  : 'tempWhitelist',
  STATUS_PINNED         : 'pinned',
  STATUS_APP_WINDOW     : 'appWindow',
  STATUS_GROUPED_TAB    : 'groupedTab',
  STATUS_TAB_GROUP      : 'tabGroup',
  STATUS_WHITELISTED    : 'whitelisted',
  STATUS_CHARGING       : 'charging',
  STATUS_NOCONNECTIVITY : 'noConnectivity',
  STATUS_UNKNOWN        : 'unknown',

  debugInfo   : false,
  debugError  : false,
  captureLogs : false,

  contains(array, value) {
    for (let i = 0; i < array.length; i++) {
      if (array[i] === value) return true;
    }
    return false;
  },

  // Races promise against a timer (#544). If the timer fires first, the result is whatever
  // onTimeout() returns, or a rejection with whatever it throws. Nothing cancels the
  // underlying work: a later rejection of promise is already handled here, so it is never
  // reported as unhandled, and a caller that wants a late result keeps its own reference
  // to promise. ms is clamped to [0, 2^31-1], the range setTimeout() honours (above it the
  // timer would fire at once); a NaN ms is a caller bug and rejects with a RangeError.
  withTimeout(promise, ms, onTimeout) {
    if (Number.isNaN(ms)) {
      return Promise.reject(new RangeError(`withTimeout: invalid ms ${ms}`));
    }
    return new Promise((resolve, reject) => {
      // The first resolve()/reject() decides the outcome, even when onTimeout() returns a
      // promise that is still pending; later calls are no-ops. Promise.resolve() makes a
      // non-thenable input settle through the same path instead of throwing here with the
      // timer already armed.
      const timer = setTimeout(() => {
        try {
          resolve(onTimeout?.());
        }
        catch (error) {
          reject(error);
        }
      }, Math.min(Math.max(0, ms), MAX_TIMER_DELAY_MS));
      Promise.resolve(promise).then(
        (value) => {
          clearTimeout(timer);
          resolve(value);
        },
        (error) => {
          clearTimeout(timer);
          reject(error);
        }
      );
    });
  },

  dir(object) {
    if (gsUtils.debugInfo) {
      // eslint-disable-next-line no-console
      console.dir(object);
    }
  },
  log(id, text, ...args) {
    args = args || [];
    if (gsUtils.debugInfo) {
      // eslint-disable-next-line no-console
      console.log(id, (`${new Date()  }`).split(' ')[4], text, ...args);
    }
    if (gsUtils.captureLogs) {
      _appendEntry('I', id, [text, ...args]);
      _scheduleFlush();
    }
  },
  highlight(text, ...args) {
    // The console.log path in log() is gated behind gsUtils.debugInfo, which nothing ever
    // enables — the only live sink is the captured log buffer, which does no printf-style
    // %s/%c substitution. Passing a console format string here just leaked a literal
    // "highlight: %s %c%s" + "color:red" into every buffered line for no benefit.
    gsUtils.log('highlight', text, ...args);
  },
  warning(id, text, ...args) {
    args = args || [];
    if (gsUtils.debugError) {
      const ignores = ['Error', 'gsUtils', 'gsMessages'];
      const errorLine = gsUtils
        .getStackTrace()
        .split('\n')
        .filter((o) => !ignores.find((p) => o.indexOf(p) >= 0))
        .join('\n');
      // eslint-disable-next-line no-console
      console.warn('WARNING:', id, (`${new Date()  }`).split(' ')[4], text, ...args, `\n${errorLine}`);
    }
    if (gsUtils.captureLogs || gsUtils.debugError) {
      _appendEntry('W', id, [text, ...args]);
      _scheduleFlush();
    }
  },
  error(id, errorObj, ...args) {
    if (errorObj === undefined) {
      errorObj = id;
      id = '?';
    }
    //NOTE: errorObj may be just a string :/
    const errorMessage = errorObj?.hasOwnProperty?.('message')
      ? errorObj.message
      : typeof errorObj === 'string'
        ? errorObj
        : JSON.stringify(errorObj, null, 2);
    if (gsUtils.debugError) {
      const stackTrace = errorObj?.hasOwnProperty?.('stack')
        ? errorObj.stack
        : gsUtils.getStackTrace();
      // eslint-disable-next-line no-console
      console.log(id, (`${new Date()  }`).split(' ')[4], 'Error:');
      // eslint-disable-next-line no-console
      console.error(
        gsUtils.getPrintableError(errorMessage, stackTrace, ...args),
      );
    }
    // Always buffer errors regardless of flags
    _appendEntry('E', id, [errorMessage, ...args]);
    _flushNow();
  },
  // Puts all the error args into a single printable string so that all the info is displayed in the error console
  getPrintableError(errorMessage, stackTrace, ...args) {
    let errorString = errorMessage;
    errorString += `\n${args.map((o) => JSON.stringify(o, null, 2)).join('\n')}`;
    errorString += `\n${stackTrace}`;
    return errorString;
  },
  getStackTrace() {
    const obj = {};
    if ('captureStackTrace' in Error && typeof Error.captureStackTrace === 'function') {
      Error.captureStackTrace(obj, gsUtils.getStackTrace);
      return obj.stack;
    }
  },

  isDebugInfo() {
    return gsUtils.debugInfo;
  },

  isDebugError() {
    return gsUtils.debugError;
  },

  setDebugInfo(value) {
    gsUtils.debugInfo = value;
  },

  setDebugError(value) {
    gsUtils.debugError = value;
  },

  isCaptureLogs() {
    return gsUtils.captureLogs;
  },

  setCaptureLogs(value) {
    gsUtils.captureLogs = value;
    if (typeof chrome !== 'undefined' && chrome.storage) {
      chrome.storage.local.set({ gsCaptureVerbose: value });
    }
  },

  // Called from background.js's 'clearLogs' case (reached by messaging from the debug
  // page) — kept as a message rather than debug.js calling gsIndexedDb directly, so the
  // service worker's own not-yet-flushed _pendingEntries get dropped too, not just this
  // context's. Any context could safely write to gsIndexedDb directly now (unlike the old
  // chrome.storage.local design, IndexedDB needs no single designated writer), but another
  // context's own _pendingEntries — captured just before the clear and not yet flushed —
  // could still land afterward without the cutoff written here: CLEARED_AT_KEY is set
  // first, so every flush from here on (this context's and every other's) drops any
  // entry timestamped before it, closing the race rather than just shrinking it.
  //
  // The cutoff write is a prerequisite, not best-effort: proceeding to clear IndexedDB
  // without it landing leaves every other context's pre-clear stragglers free to
  // repopulate the store on their next flush, silently reopening the exact race this
  // exists to close. debug.js's "Clear log" button already surfaces a false return value
  // as "clear failed" rather than assuming success, so failing here (without touching
  // IndexedDB at all) is the accurate outcome, not a regression.
  async clearLogBuffer() {
    const clearedAt = Date.now();
    if (typeof chrome === 'undefined' || !chrome.storage) return false;
    try {
      await chrome.storage.local.set({ [CLEARED_AT_KEY]: clearedAt });
    } catch (e) {
      gsUtils.error('gsUtils', 'clearLogBuffer: failed to persist clearedAt cutoff', e);
      return false;
    }
    _pendingEntries.length = 0;
    return gsIndexedDb.clearLogEntries();
  },

  isDiscardedTab(tab) {
    return tab.discarded;
  },

  /**
   * Tab Health signature for the Chrome/Edge grouped-tab restore bug (crbug.com/522338670).
   * Chrome 150 fixed it natively: from then on a grouped, discarded, suspended tab is just
   * unloaded by the browser, not broken (#551). An unknown version keeps the check on.
   *
   * @param {chrome.tabs.Tab} tab
   * @param {number|false} [chromeVersion]  Chromium major from the user agent (Edge, Brave
   *   and Opera report it too, so the gate holds on forks)
   */
  isBrokenGroupedDiscardedTab(tab, chromeVersion = gsUtils.getChromeVersion()) {
    return tab.groupId > 0 && tab.discarded && gsUtils.isSuspendedUrl(tab.url ?? '')
      && !(chromeVersion && chromeVersion >= 150);
  },

  /**
   * Brave grouped-tab bug: a grouped New Tab page is only broken when a saved session
   * (newest-first, excluding the current one) had a suspended tab at its window rank and
   * index, in a group with the same title and colour; otherwise it is a real New Tab page
   * (#551, #565). Group ids change across a restart, hence title and colour.
   *
   * @param {chrome.tabs.Tab[]} newtabTabs
   * @param {number[]} currentWindowIds  sorted list of current window IDs
   * @param {Array<{sessionId: string, windows?: Array<{id: number, tabs?: Array<{index: number, groupId?: number, url?: string}>}>, tabGroups?: chrome.tabGroups.TabGroup[]}>} sessions
   * @param {string} currentSessionId
   * @param {Record<number, chrome.tabGroups.TabGroup>} currentGroups  current groups by id
   * @returns {Map<number, string>} tab id -> suspended URL to restore, matched tabs only
   */
  findSavedSuspendedUrls(newtabTabs, currentWindowIds, sessions, currentSessionId, currentGroups) {
    const sameGroup = (a, b) => Boolean(a && b) && a.title === b.title && a.color === b.color;
    const savedSessions = sessions
      .filter(s => s.sessionId !== currentSessionId && s.windows?.length)
      .map(s => ({
        windowsSorted : s.windows.filter(w => w.tabs?.length).sort((a, b) => a.id - b.id),
        groups        : new Map((s.tabGroups ?? []).map((g) => [g.id, g])),
      }));

    const urls = new Map();
    for (const tab of newtabTabs) {
      const windowRank = currentWindowIds.indexOf(tab.windowId);
      if (windowRank === -1) continue;
      const group = currentGroups?.[tab.groupId];
      for (const { windowsSorted, groups } of savedSessions) {
        const savedTab = windowsSorted[windowRank]?.tabs?.find(
          t => t.index === tab.index && gsUtils.isSuspendedUrl(t.url ?? '')
            && sameGroup(groups.get(t.groupId), group),
        );
        if (savedTab?.url) {
          urls.set(tab.id, savedTab.url);
          break;
        }
      }
    }
    return urls;
  },

  /**
   *
   * @param {chrome.tabs.Tab} tab
   * @returns {string | undefined}
   */
  getTabUrl (tab) {
    return tab.url || tab.pendingUrl;
  },

  isValidTabWithUrl(tab) {
    if (!tab || typeof tab == 'undefined') {
      return false;
    }
    const url = gsUtils.getTabUrl(tab);
    if (url && typeof url == 'string' && url.length > 0) {
      return true;
    }
    return false;
  },


  /**
   * Detect the top Chromium browsers internal URL protocols.
   * If afterScheme is provided, it should typically start with "://"
   * @param {string} [url]
   * @param {string} [afterScheme]
   * @returns {boolean}
   */
  isBrowserInternalURL(url, afterScheme) {
    const after = afterScheme ?? ':';
    const ret   = Boolean((url ?? '').match(new RegExp(`^(about|chrome|edge|opera|brave|vivaldi|browser|arc)${after}`, 'i')));
    // gsUtils.log('gsUtils', 'isBrowserSpecialURL', url, afterScheme, ret);
    return ret;
  },

  /**
   * tests for non-standard web pages
   * suspended tabs are not considered "Special"
   * @param {chrome.tabs.Tab} tab
   * @returns {boolean}
   */
  isSpecialTab(tab) {
    if (!gsUtils.isValidTabWithUrl(tab)) {
      return false;
    }
    if (gsUtils.isSuspendedTab(tab, true)) {
      return false;
    }
    const url = gsUtils.getTabUrl(tab);
    // Only what getOriginalUrl() will hand back later may be suspended: browser-internal
    // pages, chrome-extension:// pages (ours or other extensions'), data:, blob:,
    // view-source: and the like are all "special". Sharing isSuspendableUrl() with
    // getOriginalUrl() is what keeps suspension and unsuspension from disagreeing.
    return ( !gsUtils.isSuspendableUrl(url) || gsUtils.isBlockedFileTab(tab) );
  },

  isFileTab(tab) {
    if (!gsUtils.isValidTabWithUrl(tab)) {
      return false;
    }
    const url = gsUtils.getTabUrl(tab);
    if (url?.startsWith('file')) {
      return true;
    }
    return false;
  },

  //tests if the page is a file:// page AND the extension can't actually suspend it
  //yet (toggle off, host permission not granted, or both - see gsSession.isFileUrlsUsable)
  isBlockedFileTab(tab) {
    if (gsUtils.isFileTab(tab) && !gsSession.isFileUrlsUsable()) {
      return true;
    }
    return false;
  },

  //does not include suspended pages!
  isInternalTab(tab) {
    if (!gsUtils.isValidTabWithUrl(tab)) {
      return false;
    }
    const url = gsUtils.getTabUrl(tab);
    const isLocalExtensionPage = url?.startsWith(chrome.runtime.getURL(''));
    return isLocalExtensionPage && !gsUtils.isSuspendedTab(tab);
  },

  isProtectedPinnedTab: async (tab) => {
    const ignorePinned = await gsStorage.getOption(gsStorage.IGNORE_PINNED);
    return ignorePinned && tab.pinned;
  },

  isProtectedAudibleTab: async (tab) => {
    const ignoreAudible = await gsStorage.getOption(gsStorage.IGNORE_AUDIO);
    return ignoreAudible && tab.audible;
  },

  isProtectedActiveTab: async (tab) => {
    const ignoreActiveTabs = await gsStorage.getOption(gsStorage.IGNORE_ACTIVE_TABS);
    return ( await tgs.isCurrentFocusedTab(tab) || (ignoreActiveTabs && tab.active) );
  },

  // #154: covers both "Create Shortcut → Open as window" and an installed PWA
  // ("Install <site>" from the address bar) — both open in a chrome.windows window of
  // type 'app', not 'normal'. Deliberately not extended to 'popup': that also catches a
  // site's own transient window.open() popups, which aren't the "app-like tool I keep
  // open" case this option exists for. tab itself carries no window-type property, so
  // this needs its own chrome.windows.get() rather than reading straight off tab like
  // the sibling isProtectedXxxTab() checks above.
  //
  // Kept separate from isProtectedAppWindowTab() below (which also gates on the setting
  // being on) so performPostSaveUpdates()'s timer-reset predicate can ask "is this tab in
  // an app window" on its own — the setting there has *already* flipped to its new value
  // by the time that predicate runs, so re-checking through isProtectedAppWindowTab()
  // would just re-read the same already-off setting and always report false, the same
  // gap a Codex review round caught: disabling this option never re-armed a timer that
  // had already fired and been rejected while the tab was still protected.
  isTabInAppWindow: async (tab) => {
    try {
      const win = await chrome.windows.get(tab.windowId);
      return win.type === 'app';
    } catch (e) {
      // Window already closed/gone by the time this ran — not a real app window to protect.
      return false;
    }
  },

  isProtectedAppWindowTab: async (tab) => {
    const ignoreAppWindows = await gsStorage.getOption(gsStorage.IGNORE_APP_WINDOWS);
    return ignoreAppWindows && await gsUtils.isTabInAppWindow(tab);
  },

  // #133: split from isProtectedGroupedTab() so performPostSaveUpdates() can ask without the
  // setting gate, which has already flipped by the time it runs. Same as isTabInAppWindow().
  isTabInGroup: (tab) => {
    return !!tab && typeof tab.groupId === 'number' && tab.groupId !== chrome.tabGroups.TAB_GROUP_ID_NONE;
  },

  isProtectedGroupedTab: async (tab) => {
    const ignoreGroupedTabs = await gsStorage.getOption(gsStorage.IGNORE_GROUPED_TABS);
    return ignoreGroupedTabs && gsUtils.isTabInGroup(tab);
  },

  // no global on/off to gate on: opted into one group at a time (#133)
  isProtectedTabGroupTab: async (tab) => {
    // read the list first: it is empty for everyone not using the feature
    if (!(await gsStorage.getOption(gsStorage.NEVER_SUSPEND_GROUPS))) {
      return false;
    }
    return (await gsUtils.getTabGroupExemption(tab)).exempt;
  },

  // Note: Normal tabs may be in a discarded state
  isNormalTab(tab, excludeDiscarded) {
    excludeDiscarded = excludeDiscarded || false;
    return (
      !gsUtils.isSpecialTab(tab) &&
      !gsUtils.isSuspendedTab(tab, true) &&
      (!excludeDiscarded || !gsUtils.isDiscardedTab(tab))
    );
  },

  isSuspendedTab(tab, looseMatching) {
    const url = tab.url || tab.pendingUrl;
    return gsUtils.isSuspendedUrl(url, looseMatching);
  },

  isSuspendedUrl(url, looseMatching) {
    if (!url) {
      return false;
    }
    else if (looseMatching) {
      return url.indexOf('suspended.html') > 0;
    }
    else {
      return url.indexOf(chrome.runtime.getURL('suspended.html')) === 0;
    }
  },

  shouldSuspendDiscardedTabs: async () => {
    const suspendInPlaceOfDiscard = await gsStorage.getOption(gsStorage.SUSPEND_IN_PLACE_OF_DISCARD);
    const discardInPlaceOfSuspend = await gsStorage.getOption(gsStorage.DISCARD_IN_PLACE_OF_SUSPEND);
    return suspendInPlaceOfDiscard && !discardInPlaceOfSuspend;
  },

  removeTabsByUrlAsPromised(url) {
    return new Promise(async (resolve) => {
      const tabs = await gsChrome.tabsQuery({ url });
      const tabIds = tabs.map((tab) => tab.id).filter((item) => item !== undefined);
      chrome.tabs.remove(tabIds, () => {
        resolve(null);
      });
    });
  },

  createTabAndWaitForFinishLoading(url, maxWaitTimeInMs) {
    return new Promise(async (resolve) => {
      let tab = await gsChrome.tabsCreate(url);
      const retryUntil = Date.now() + (maxWaitTimeInMs || 1000);
      let loaded = false;
      while (tab && !loaded && Date.now() < retryUntil) {
        loaded = tab.status === 'complete';
        if (!loaded) {
          await gsUtils.setTimeout(200);
          tab = await gsChrome.tabsGet(tab.id);
        }
      }
      resolve(tab);
    });
  },

  createWindowAndWaitForFinishLoading(createData, maxWaitTimeInMs) {
    return new Promise(async (resolve) => {
      let window = await gsChrome.windowsCreate(createData);
      maxWaitTimeInMs = maxWaitTimeInMs || 1000;
      const retryUntil = Date.now() + maxWaitTimeInMs;
      let loaded = false;
      while (!loaded && Date.now() < retryUntil) {
        window = await gsChrome.windowsGet(window.id);
        loaded = window.tabs.length > 0 && window.tabs[0].status === 'complete';
        if (!loaded) {
          await gsUtils.setTimeout(200);
        }
      }
      resolve(window);
    });
  },

  checkWhiteList: async (url) => {
    const whitelist = await gsStorage.getOption(gsStorage.WHITELIST);
    return gsUtils.checkSpecificWhiteList(url, whitelist);
  },

  checkSpecificWhiteList(url, whitelistString) {
    const whitelistItems = whitelistString ? whitelistString.split(/[\s\n]+/) : [];
    const whitelisted = whitelistItems.some((item) => {
      return gsUtils.testForMatch(item, url);
    }, this);
    return whitelisted;
  },

  // URLs on this list always suspend after the normal timeout, bypassing the pinned/
  // audible/form-input protections that would otherwise keep them open (#103). Global
  // protections (offline, charging, "never suspend") and an explicit per-tab pause are
  // still respected, this only overrides the passive/automatic ones.
  checkAlwaysSuspendList: async (url) => {
    const list = await gsStorage.getOption(gsStorage.ALWAYS_SUSPEND_LIST);
    return gsUtils.checkSpecificAlwaysSuspendList(url, list);
  },

  checkSpecificAlwaysSuspendList(url, listString) {
    const listItems = listString ? listString.split(/[\s\n]+/) : [];
    return listItems.some((item) => gsUtils.testForMatch(item, url));
  },

  // "<color>:<title>", colors never containing a colon and titles being free to (#133).
  // Null without a title: a bare colour is not an identifier, it matches every untitled group
  // of that colour, including ones created later that nobody would think to check.
  getTabGroupKey(group) {
    // Normalised at the single producer, since stored lines are trimmed: a title with
    // trailing whitespace or a newline would otherwise match nothing, silently. The named
    // test runs on the normalised title, or spaces alone would produce a bare colour key.
    const title = (group?.title ?? '').replace(/[\r\n]+/g, ' ').trim();
    if (!title) {
      return null;
    }
    return `${group.color}:${title}`;
  },

  // null unless colour plus a real title, which makes it the test for a well-formed key
  parseTabGroupKey(groupKey) {
    const separatorIndex = (groupKey ?? '').indexOf(':');
    if (separatorIndex === -1) {
      return null;
    }
    const title = groupKey.substring(separatorIndex + 1);
    if (!title.trim()) {
      return null;
    }
    return {
      color : groupKey.substring(0, separatorIndex),
      title,
    };
  },

  // The key a group is MATCHED by: its own, or the last named key it wore this session, so
  // clearing a title does not unprotect it. The one place this rule lives.
  resolveTabGroupKey(group, lastKey) {
    return gsUtils.getTabGroupKey(group) ?? lastKey ?? null;
  },

  // the one answer the suspend check and the toggle share: the group's own key (named only),
  // the key it is matched by, and whether that one is on the list
  getTabGroupExemption: async (tab) => {
    const none = { liveKey : null, groupKey : null, exempt : false };
    if (!gsUtils.isTabInGroup(tab)) {
      return none;
    }
    const group = await gsChrome.tabGroupsGet(tab.groupId);
    if (!group) {
      return none;
    }
    const groupKey = gsUtils.resolveTabGroupKey(group, await tgs.getLastTabGroupKey(tab.groupId));
    return {
      liveKey : gsUtils.getTabGroupKey(group),
      groupKey,
      exempt  : groupKey !== null && gsUtils.checkSpecificNeverSuspendGroups(
        groupKey, await gsStorage.getOption(gsStorage.NEVER_SUSPEND_GROUPS),
      ),
    };
  },

  checkSpecificNeverSuspendGroups(groupKey, listString) {
    const listItems = listString ? listString.split('\n') : [];
    return listItems.some((item) => item.trim() === groupKey);
  },

  // only reachable from a synced change: a local toggle reconciles its own tabs
  tabGroupLeftNeverSuspendList: async (tab, oldList, newList) => {
    const { groupKey } = await gsUtils.getTabGroupExemption(tab);
    return groupKey !== null
      && gsUtils.checkSpecificNeverSuspendGroups(groupKey, oldList)
      && !gsUtils.checkSpecificNeverSuspendGroups(groupKey, newList);
  },

  // Not cleanupWhitelist(): that splits on whitespace and would tear a title with a space in
  // it. A line without a real title is dropped, getTabGroupKey() being unable to produce one.
  cleanupTabGroupList(listString) {
    const listItems = new Set();
    for (const line of (listString ?? '').split('\n')) {
      const item = line.trim();
      if (item && gsUtils.parseTabGroupKey(item)) {
        listItems.add(item);
      }
    }
    return [...listItems].sort().join('\n');
  },

  removeFromWhitelist: async (url) => {
    const oldWhitelistString = (await gsStorage.getOption(gsStorage.WHITELIST)) || '';
    const whitelistItems = oldWhitelistString.split(/[\s\n]+/).sort();
    let i;

    for (i = whitelistItems.length - 1; i >= 0; i--) {
      if (gsUtils.testForMatch(whitelistItems[i], url)) {
        whitelistItems.splice(i, 1);
      }
    }
    const whitelistString = whitelistItems.join('\n');
    await gsStorage.setOptionAndSync(gsStorage.WHITELIST, whitelistString);

    const key = gsStorage.WHITELIST;
    gsUtils.performPostSaveUpdates(
      [key],
      { [key]: oldWhitelistString },
      { [key]: whitelistString },
    );
  },

  testForMatch(whitelistItem, word) {
    if (whitelistItem.length < 1) {
      return false;

      //test for regex ( must be of the form /foobar/ )
    }
    else if (
      whitelistItem.length > 2 &&
      whitelistItem.indexOf('/') === 0 &&
      whitelistItem.indexOf('/', whitelistItem.length - 1) !== -1
    ) {
      whitelistItem = whitelistItem.substring(1, whitelistItem.length - 1);
      try {
        new RegExp(whitelistItem);
      }
      catch (e) {
        return false;
      }
      return new RegExp(whitelistItem).test(word);

      // test as substring
    }
    else {
      return word.indexOf(whitelistItem) >= 0;
    }
  },

  saveToWhitelist: async (newString) => {
    const oldWhitelistString = (await gsStorage.getOption(gsStorage.WHITELIST)) || '';
    let newWhitelistString = `${oldWhitelistString  }\n${  newString}`;
    newWhitelistString = gsUtils.cleanupWhitelist(newWhitelistString);
    await gsStorage.setOptionAndSync(gsStorage.WHITELIST, newWhitelistString);

    const key = gsStorage.WHITELIST;
    gsUtils.performPostSaveUpdates(
      [key],
      { [key]: oldWhitelistString },
      { [key]: newWhitelistString },
    );
  },

  cleanupWhitelist(whitelist) {
    let whitelistItems = whitelist ? whitelist.split(/[\s\n]+/).sort() : '',
      i,
      j;

    for (i = whitelistItems.length - 1; i >= 0; i--) {
      j = whitelistItems.lastIndexOf(whitelistItems[i]);
      if (j !== i) {
        whitelistItems.splice(i + 1, j - i);
      }
      if (!whitelistItems[i] || whitelistItems[i] === '') {
        whitelistItems.splice(i, 1);
      }
    }
    if (whitelistItems.length) {
      return whitelistItems.join('\n');
    }
    else {
      return whitelistItems;
    }
  },

  documentReadyAsPromised(doc) {
    return new Promise((resolve) => {
      if (doc.readyState !== 'loading') {
        resolve(null);
      }
      else {
        doc.addEventListener('DOMContentLoaded', () => {
          resolve(null);
        });
      }
    });
  },

  async loadLocaleMessages(locale) {
    if (!locale || locale === 'auto') {
      _localeMessages = null;
      return;
    }
    try {
      const url = chrome.runtime.getURL(`_locales/${locale}/messages.json`);
      const response = await fetch(url);
      _localeMessages = response.ok ? await response.json() : null;
    }
    catch (e) {
      _localeMessages = null;
    }
  },

  initSelectArrows(parentEl) {
    parentEl.querySelectorAll('.select-wrapper select').forEach((sel) => {
      const wrapper = sel.closest('.select-wrapper');
      sel.addEventListener('focus',     () => wrapper.classList.add('is-open'));
      sel.addEventListener('blur',      () => wrapper.classList.remove('is-open'));
      sel.addEventListener('change',    () => wrapper.classList.remove('is-open'));
      sel.addEventListener('mousedown', () => {
        if (document.activeElement === sel) wrapper.classList.remove('is-open');
      });
    });
  },

  getMessage(key, substitutions) {
    if (_localeMessages?.[key]) {
      const entry = _localeMessages[key];
      let msg = entry.message || '';
      if (substitutions !== undefined && entry.placeholders) {
        const subs = Array.isArray(substitutions) ? substitutions : [substitutions];
        for (const [name, ph] of Object.entries(entry.placeholders)) {
          const idx = parseInt((ph.content || '').replace('$', ''), 10) - 1;
          if (!isNaN(idx) && subs[idx] !== undefined) {
            msg = msg.replace(new RegExp(`\\$${name}\\$`, 'gi'), subs[idx]);
          }
        }
      }
      return msg;
    }
    return chrome.i18n.getMessage(key, substitutions) || '';
  },

  localiseHtml(parentEl) {
    const replaceTagFunc = function(match, p1) {
      if (!p1) return '';
      if (_localeMessages?.[p1]) return _localeMessages[p1].message || '';
      return chrome.i18n.getMessage(p1) || '';
    };
    for (const el of parentEl.getElementsByTagName('*')) {
      if (el.hasAttribute('data-i18n')) {
        gsUtils.setLocalisedContent(
          el,
          el.getAttribute('data-i18n').replace(/__MSG_(\w+)__/g, replaceTagFunc),
          { newlines: true },
        );
      }
      if (el.hasAttribute('data-i18n-tooltip')) {
        const tooltip = el
          .getAttribute('data-i18n-tooltip')
          .replace(/__MSG_(\w+)__/g, replaceTagFunc);
        el.setAttribute('data-i18n-tooltip', tooltip);
        // The tooltip is a ::after on hover: focusable and labelled, it also reaches
        // keyboard and screen reader users.
        el.setAttribute('tabindex', '0');
        el.setAttribute('role', 'img');
        el.setAttribute('aria-label', tooltip);
      }
      if (el.hasAttribute('data-i18n-aria-label')) {
        el.setAttribute(
          'aria-label',
          el
            .getAttribute('data-i18n-aria-label')
            .replace(/__MSG_(\w+)__/g, replaceTagFunc),
        );
      }
    }
  },

  /**
   * Reads a locale message into nodes: a string for text, { tag, children } for one of
   * LOCALISED_TAGS, without its attributes. Any other tag stays in the text as written.
   * Like the HTML parser, a closing tag closes up to the open tag it matches, </br> is a
   * line break, and a closing tag that closes nothing is dropped.
   * @param {string|null|undefined} text
   * @param {{newlines?: boolean}} [options] newlines: a newline becomes a line break, as
   *   localiseHtml has always done; otherwise it stays in the text.
   * @returns {Array<string|{tag: string, children: Array}>}
   */
  parseLocalisedMarkup(text, { newlines = false } = {}) {
    const source = text ?? '';
    const root = { tag: null, children: [] };
    const open = [root];
    const current = () => open[open.length - 1];
    const appendText = (chunk) => {
      if (!chunk) return;
      const { children } = current();
      if (typeof children[children.length - 1] === 'string') children[children.length - 1] += chunk;
      else children.push(chunk);
    };
    let last = 0;
    for (const match of source.matchAll(LOCALISED_TAG_OR_NEWLINE)) {
      appendText(source.slice(last, match.index));
      last = match.index + match[0].length;
      if (match[0] === '\n' && !newlines) {
        appendText(match[0]);
        continue;
      }
      const tag = match[0] === '\n' ? 'br' : match[2].toLowerCase();
      const closing = match[1] === '/' && tag !== 'br';
      if (!LOCALISED_TAGS.includes(tag)) {
        appendText(match[0]);
      }
      else if (closing) {
        const at = open.findLastIndex((node) => node.tag === tag);
        if (at > 0) open.length = at;
      }
      else if (tag === 'br') {
        current().children.push({ tag, children: [] });
      }
      else {
        const node = { tag, children: [] };
        current().children.push(node);
        open.push(node);
      }
    }
    appendText(source.slice(last));
    return root.children;
  },

  /**
   * Replaces the content of el with a locale message, built from elements and text
   * nodes as parseLocalisedMarkup reads it. An element in TEXT_ONLY_ELEMENTS gets the
   * text alone, a line break read as a space.
   * @param {HTMLElement} el
   * @param {string|null|undefined} text
   * @param {{newlines?: boolean}} [options] passed to parseLocalisedMarkup
   */
  setLocalisedContent(el, text, options) {
    const nodes = gsUtils.parseLocalisedMarkup(text, options);
    if (TEXT_ONLY_ELEMENTS.includes(el.localName)) {
      const textOf = (list) => list
        .map((node) => (typeof node === 'string' ? node : node.tag === 'br' ? ' ' : textOf(node.children)))
        .join('');
      el.textContent = textOf(nodes);
      return;
    }
    const doc = el.ownerDocument;
    const build = (parent, nodes) => {
      for (const node of nodes) {
        if (typeof node === 'string') {
          parent.appendChild(doc.createTextNode(node));
        }
        else {
          const child = doc.createElement(node.tag);
          build(child, node.children);
          parent.appendChild(child);
        }
      }
    };
    el.replaceChildren();
    build(el, nodes);
  },

  setPageTheme(win, theme) {
    if (win.document?.body) {
      // Set theme
      const isExplicit = theme !== 'system';
      if (theme === 'system') {
        const isDark = win.matchMedia('(prefers-color-scheme: dark)').matches;
        theme = isDark ? 'dark' : 'light';
      }
      win.document.body.classList.remove('dark', 'light');
      win.document.body.classList.add(theme);
      // Mirrors an *explicit* dark/light override into localStorage, the one
      // synchronous, pre-paint storage API a suspended page has — criticalTheme.js
      // reads this cache before critical.css's background rules are ever evaluated, so
      // the override still paints correctly on first paint instead of only correcting
      // itself after this async call runs. Deliberately not cached for 'system' (a
      // Codex review round caught this): that resolves through the OS's live
      // prefers-color-scheme, which can change on its own (e.g. a scheduled night
      // theme) — caching its *current* resolution would go stale the next time the OS
      // flips, and this same higher-specificity cache class would then override the
      // now-correct, always-live media query in critical.css. Any stale cache from a
      // previous explicit override is cleared here too, so switching the setting back
      // to 'system' hands paint back to the media query immediately.
      try {
        if (isExplicit) {
          win.localStorage.setItem('gsCachedTheme', theme);
        } else {
          win.localStorage.removeItem('gsCachedTheme');
        }
      } catch { /* localStorage unavailable — criticalTheme.js falls back to OS preference */ }
    }
  },

  async documentReadyAndLocalisedAsPromised(win) {
    await gsUtils.documentReadyAsPromised(win.document);
    const locale = await gsStorage.getOption(gsStorage.LANGUAGE);
    await gsUtils.loadLocaleMessages(locale);
    gsUtils.localiseHtml(win.document);
    await gsMascot.applyToDocument(win.document);

    const vEl = win.document.getElementById('headerVersion');
    if (vEl) vEl.textContent = `v${  chrome.runtime.getManifest().version}`;

    if (win.document?.body) {
      const theme = await gsStorage.getOption(gsStorage.THEME);
      this.setPageTheme(win, theme);
      // Unhide the body. On suspended.html this is also the fallback for an initTab() that
      // is late or never comes, so the page is not left blank. It can therefore show the
      // page before initTab() has set the url and attached the click handlers, and a click
      // in that gap does nothing. Gating it on initTab() needs a timeout fallback of its own,
      // which changes startup behaviour with many suspended tabs (#320, #473).
      setTimeout(() => {
        win.document.body.classList.add('visible');
      }, 100);
    }
  },

  generateSuspendedUrl: (url, title, scrollPos) => {
    const encodedTitle = gsUtils.encodeString(title);
    const args = `#ttl=${encodedTitle}&pos=${scrollPos || '0'}&uri=${url}`;
    return chrome.runtime.getURL(`suspended.html${  args}`);
  },

  /**
   * @param {string | URL} url
   * @param {string | URL | undefined} [base]
   * @returns {URL | undefined}
   */
  getNewURL(url, base) {
    try {
      return new URL(url, base);
    }
    catch (error) { /* do nothing */ }
  },

  /**
   * @param {string | undefined} url
   * @returns string | undefined
   */
  getRootUrlNew(url) {
    // @TODO: Make some unit tests to verify getRootUrl vs getRootUrlNew
    if (!url || url.match('^(data|file):')) return;
    const fullURL = this.getNewURL(url);
    const newURL  = this.getNewURL(`//${fullURL?.host}`, fullURL);
    return newURL?.toString();
  },

  getRootUrl(url, includePath, includeScheme) {
    let rootUrlStr = url;
    let scheme;

    // temporarily remove scheme
    if (rootUrlStr.indexOf('//') > 0) {
      scheme = rootUrlStr.substring(0, rootUrlStr.indexOf('//') + 2);
      rootUrlStr = rootUrlStr.substring(rootUrlStr.indexOf('//') + 2);
    }

    // remove path
    if (!includePath) {
      if (scheme === 'file://') {
        rootUrlStr = rootUrlStr.replace(new RegExp('/[^/]*$', 'g'), '');
      }
      else {
        const pathStartIndex =
          rootUrlStr.indexOf('/') > 0
            ? rootUrlStr.indexOf('/')
            : rootUrlStr.length;
        rootUrlStr = rootUrlStr.substring(0, pathStartIndex);
      }
    }
    else {
      // remove query string
      let match = rootUrlStr.match(/\/?[?#]+/);
      if (match) {
        rootUrlStr = rootUrlStr.substring(0, match.index);
      }
      // remove trailing slash
      match = rootUrlStr.match(/\/$/);
      if (match) {
        rootUrlStr = rootUrlStr.substring(0, match.index);
      }
    }

    // readd scheme
    if (scheme && includeScheme) {
      rootUrlStr = scheme + rootUrlStr;
    }
    return rootUrlStr;
  },

  getHashVariable(key, urlStr) {
    let valuesByKey = {},
      keyPairRegEx = /^(.+)=(.+)/,
      hashStr;

    if (!urlStr || urlStr.length === 0 || urlStr.indexOf('#') === -1) {
      return false;
    }

    //extract hash component from url
    hashStr = urlStr.replace(/^[^#]+#+(.*)/, '$1');

    if (hashStr.length === 0) {
      return false;
    }

    //handle possible unencoded final var called 'uri'
    const uriIndex = hashStr.indexOf('uri=');
    if (uriIndex >= 0) {
      valuesByKey.uri = hashStr.substr(uriIndex + 4);
      hashStr = hashStr.substr(0, uriIndex);
    }

    hashStr.split('&').forEach((keyPair) => {
      if (keyPair?.match(keyPairRegEx)) {
        valuesByKey[keyPair.replace(keyPairRegEx, '$1')] = keyPair.replace(
          keyPairRegEx,
          '$2',
        );
      }
    });
    return valuesByKey[key] || false;
  },
  getSuspendedTitle(urlStr) {
    return gsUtils.decodeString(gsUtils.getHashVariable('ttl', urlStr) || '');
  },
  getSuspendedScrollPosition(urlStr) {
    return gsUtils.decodeString(gsUtils.getHashVariable('pos', urlStr) || '');
  },

  /**
   * @param   {chrome.tabs.Tab} tab
   * @returns {Promise<boolean>}
   */
  async resuspendSuspendedTab(tab) {
    gsUtils.log(tab.id, 'Resuspending unresponsive suspended tab.');
    if (await gsChrome.contextGetByTabId(tab.id)) {
      await tgs.setTabStatePropForTabId(tab.id, tgs.STATE_DISABLE_UNSUSPEND_ON_RELOAD, true);
    }
    const reloadOk = await gsChrome.tabsReload(tab.id);
    return reloadOk;
  },

  // The only schemes a tab may have when this extension suspends it, and therefore the only
  // ones getOriginalUrl() hands back. suspended.html is web-accessible, so any web page can
  // open one with an arbitrary "uri=" in the hash and the extension treats it as its own;
  // whatever comes back out of getOriginalUrl() then goes to chrome.tabs.update() /
  // chrome.tabs.create(), which an extension may point at chrome:// and data: urls that web
  // content cannot reach by itself. Anything outside this list is dropped.
  //
  // file: stays in deliberately: suspending file:// tabs is a feature (permissions.html
  // walks users through granting file access). The residual risk is a forged placeholder
  // taking a click to a local file, only for users who granted that access, and only to
  // display it: no read-back to the page. Closing that needs an ownership marker on the
  // suspended urls we generate, which would also break adopting other suspenders' tabs
  // (background.js claimTab), so it is a separate decision.
  SUSPENDABLE_SCHEMES: ['http:', 'https:', 'file:'],

  /**
   * @param {string | undefined} url
   * @returns {boolean}
   */
  isSuspendableUrl(url) {
    if (!url) return false;
    return gsUtils.SUSPENDABLE_SCHEMES.includes(gsUtils.getNewURL(url)?.protocol);
  },

  /**
   * The url a suspended tab was suspended from, or '' when the suspended url carries none
   * or carries one this extension could never have produced (see SUSPENDABLE_SCHEMES).
   * @param {string} urlStr
   * @returns {string}
   */
  getOriginalUrl(urlStr) {
    const original =
      gsUtils.getHashVariable('uri', urlStr) ||
      gsUtils.decodeString(gsUtils.getHashVariable('url', urlStr) || '');
    return gsUtils.isSuspendableUrl(original) ? original : '';
  },
  getCleanTabTitle(tab) {
    let cleanedTitle = gsUtils.decodeString(tab.title);
    if (
      !cleanedTitle ||
      cleanedTitle === '' ||
      cleanedTitle === gsUtils.decodeString(tab.url) ||
      cleanedTitle === 'Suspended Tab'
    ) {
      if (gsUtils.isSuspendedTab(tab)) {
        cleanedTitle =
          gsUtils.getSuspendedTitle(tab.url) || gsUtils.getOriginalUrl(tab.url);
      }
      else {
        cleanedTitle = tab.url;
      }
    }
    return cleanedTitle;
  },
  decodeString(string) {
    try {
      return decodeURIComponent(string);
    }
    catch (e) {
      return string;
    }
  },
  encodeString(string) {
    try {
      return encodeURIComponent(string);
    }
    catch (e) {
      return string;
    }
  },

  formatHotkeyString(hotkeyString) {
    return hotkeyString
      .replace(/Command/, '⌘')
      .replace(/[⌘\u2318]/, ' ⌘ ')
      .replace(/[⇧\u21E7]/, ' Shift ')
      .replace(/[⌃\u8963]/, ' Ctrl ')
      .replace(/[⌥\u8997]/, ' Option ')
      .replace(/\+/g, ' ')
      .replace(/ +/g, ' ')
      .trim()
      .replace(/[ ]/g, ' \u00B7 ');
  },

  async getSuspendedTabCount() {
    const currentTabs = await gsChrome.tabsQuery();
    const currentSuspendedTabs = currentTabs.filter((tab) =>
      gsUtils.isSuspendedTab(tab),
    );
    return currentSuspendedTabs.length;
  },

  htmlEncode(text) {
    const pre = document.createElement('pre').appendChild(document.createTextNode(text));
    return pre.parentElement?.innerHTML;
  },

  getChromeVersion() {
    const raw = navigator.userAgent.match(/Chrom(e|ium)\/([0-9]+)\./);
    return raw ? parseInt(raw[2], 10) : false;
  },

  generateHashCode(text) {
    let hash = 0,
      i,
      chr,
      len;
    if (!text) return hash;
    for (i = 0, len = text.length; i < len; i++) {
      chr = text.charCodeAt(i);
      hash = (hash << 5) - hash + chr;
      hash |= 0; // Convert to 32bit integer
    }
    return Math.abs(hash);
  },

  performPostSaveUpdates(changedSettingKeys, oldValueBySettingKey, newValueBySettingKey) {
    // gsUtils.log('gsUtils', 'performPostSaveUpdates');
    const updateMascot = changedSettingKeys.includes(gsStorage.LEGACY_MASCOT);
    const updateTheme = changedSettingKeys.includes(gsStorage.THEME);
    const updatePreviewMode = changedSettingKeys.includes(gsStorage.SCREEN_CAPTURE);
    const updateDiscardAfterSuspend = changedSettingKeys.includes(gsStorage.DISCARD_AFTER_SUSPEND);
    const updateIgnoreForms = changedSettingKeys.includes(gsStorage.IGNORE_FORMS);
    const updateSuspendInPlaceOfDiscard = changedSettingKeys.includes(gsStorage.SUSPEND_IN_PLACE_OF_DISCARD);

    if (updateMascot) {
      tgs.refreshDefaultIcon();
      tgs.setIconStatusForActiveTab();
    }
    chrome.tabs.query({}, async (tabs) => {
      let settingsPromise = null;
      for (const tab of tabs) {
        if (gsUtils.isSpecialTab(tab)) {
          continue;
        }

        if (gsUtils.isSuspendedTab(tab)) {
          //If toggling IGNORE_PINNED, IGNORE_ACTIVE_TABS, IGNORE_APP_WINDOWS or IGNORE_GROUPED_TABS to TRUE, then unsuspend any suspended pinned/active/app-window/grouped tabs
          if (
            (changedSettingKeys.includes(gsStorage.IGNORE_PINNED) && (await gsUtils.isProtectedPinnedTab(tab))) ||
            (changedSettingKeys.includes(gsStorage.IGNORE_ACTIVE_TABS) && (await gsUtils.isProtectedActiveTab(tab))) ||
            (changedSettingKeys.includes(gsStorage.IGNORE_APP_WINDOWS) && (await gsUtils.isProtectedAppWindowTab(tab))) ||
            (changedSettingKeys.includes(gsStorage.IGNORE_GROUPED_TABS) && (await gsUtils.isProtectedGroupedTab(tab))) ||
            // as above, for a group exempted on another device (#133): the local
            // toggle wakes its sleeping tabs itself, so over sync they would stay asleep
            (changedSettingKeys.includes(gsStorage.NEVER_SUSPEND_GROUPS) && (await gsUtils.isProtectedTabGroupTab(tab)))
          ) {
            await tgs.unsuspendTab(tab);
            continue;
          }

          // if the legacy mascot setting has changed then refresh already-suspended tabs
          if (updateMascot) {
            if (await gsChrome.contextGetByTabId(tab.id)) {
              if (tab.id) {
                chrome.tabs.sendMessage(tab.id, { action: 'updateMascot' });
              }
            }
          }

          // if theme or screenshot preferences have changed then refresh suspended tabs
          // Known, accepted limitation (Codex review round, PR #477): the 'updateTheme'
          // message below only reaches a tab whose suspended.html context is currently
          // alive (contextGetByTabId() below), which is also the only way anything can
          // write to setPageTheme()'s localStorage pre-paint cache — MV3 service workers
          // (this code) have no localStorage of their own to refresh it directly. A
          // synced theme change landing while a given suspended tab isn't currently
          // loaded leaves that tab's cache stale until it's next reactivated, one
          // self-correcting flash at that point via the normal async setTheme() call,
          // same as this cache's baseline behaviour before it existed at all.
          if (updateTheme || updatePreviewMode) {
            if (await gsChrome.contextGetByTabId(tab.id)) {
              if (updateTheme) {
                gsStorage.getOption(gsStorage.THEME).then((theme) => {
                  // @TODO favicon will probably fail here if it can't create a DOM Image
                  gsFavicon.getFaviconMeta(tab).then((faviconMeta) => {
                    const isLowContrastFavicon = faviconMeta.isDark || false;
                    if (tab.id) {
                      chrome.tabs.sendMessage(tab.id, { action: 'updateTheme', tab, theme, isLowContrastFavicon });
                    }
                  });
                });
              }
              if (updatePreviewMode) {
                gsStorage.getOption(gsStorage.SCREEN_CAPTURE).then((previewMode) => {
                  if (tab.id) {
                    chrome.tabs.sendMessage(tab.id, { action: 'updatePreviewMode', tab, previewMode });
                  }
                });
              }
            }
          }

          //if discardAfterSuspend has changed then updated discarded tabs
          if (updateDiscardAfterSuspend) {
            gsStorage.getOption(gsStorage.DISCARD_AFTER_SUSPEND).then((discardAfterSuspend) => {
              if (
                discardAfterSuspend &&
                gsUtils.isSuspendedTab(tab) &&
                !gsUtils.isDiscardedTab(tab)
              ) {
                gsTabDiscardManager.queueTabForDiscard(tab);
              }
              return;
            });
          }
        }

        if (!gsUtils.isNormalTab(tab, true)) {
          continue;
        }

        //update content scripts of normal tabs
        if (updateIgnoreForms) {
          gsMessages.sendUpdateToContentScriptOfTab(tab); //async. unhandled error
        }

        settingsPromise = settingsPromise ?? gsStorage.getSettings();
        settingsPromise.then(async (settings) => {
          //update suspend timers
          const updateSuspendTime =
            changedSettingKeys.includes(gsStorage.SUSPEND_TIME) ||
            (changedSettingKeys.includes(gsStorage.SUSPEND_TIME_ON_BATTERY) && (await tgs.isCharging()) === false) ||
            (changedSettingKeys.includes(gsStorage.IGNORE_ACTIVE_TABS) && tab.active) ||
            (changedSettingKeys.includes(gsStorage.IGNORE_PINNED) && !settings[gsStorage.IGNORE_PINNED] && tab.pinned) ||
            (changedSettingKeys.includes(gsStorage.IGNORE_AUDIO) && !settings[gsStorage.IGNORE_AUDIO] && tab.audible) ||
            (changedSettingKeys.includes(gsStorage.IGNORE_APP_WINDOWS) && !settings[gsStorage.IGNORE_APP_WINDOWS] && await gsUtils.isTabInAppWindow(tab)) ||
            (changedSettingKeys.includes(gsStorage.IGNORE_GROUPED_TABS) && !settings[gsStorage.IGNORE_GROUPED_TABS] && gsUtils.isTabInGroup(tab)) ||
            (changedSettingKeys.includes(gsStorage.IGNORE_WHEN_OFFLINE) && !settings[gsStorage.IGNORE_WHEN_OFFLINE] && !navigator.onLine) ||
            (changedSettingKeys.includes(gsStorage.IGNORE_WHEN_CHARGING) && !settings[gsStorage.IGNORE_WHEN_CHARGING] && await tgs.isCharging()) ||
            (changedSettingKeys.includes(gsStorage.WHITELIST) &&
              ( gsUtils.checkSpecificWhiteList(tab.url, oldValueBySettingKey[gsStorage.WHITELIST]) &&
               !gsUtils.checkSpecificWhiteList(tab.url, newValueBySettingKey[gsStorage.WHITELIST])
              )
            ) ||
            // A tab newly added to the "always suspend" list may currently be protected
            // (pinned/audible/active) with its timer already fired-and-rejected once, and
            // nothing else would re-arm it, it'd just sit open indefinitely (#103 review).
            (changedSettingKeys.includes(gsStorage.ALWAYS_SUSPEND_LIST) &&
              ( !gsUtils.checkSpecificAlwaysSuspendList(tab.url, oldValueBySettingKey[gsStorage.ALWAYS_SUSPEND_LIST]) &&
               gsUtils.checkSpecificAlwaysSuspendList(tab.url, newValueBySettingKey[gsStorage.ALWAYS_SUSPEND_LIST])
              )
            ) ||
            // Same shape as the whitelist case above, for a group that dropped off the
            // never-suspend list on another device (#133): its tabs' timers fired and were
            // rejected while it was protected, and nothing else would re-arm them here.
            (changedSettingKeys.includes(gsStorage.NEVER_SUSPEND_GROUPS) &&
              (await gsUtils.tabGroupLeftNeverSuspendList(
                tab,
                oldValueBySettingKey[gsStorage.NEVER_SUSPEND_GROUPS],
                newValueBySettingKey[gsStorage.NEVER_SUSPEND_GROUPS],
              ))
            );
          if (updateSuspendTime) {
            await tgs.resetAutoSuspendTimerForTab(tab);
          }
        });

        //if SuspendInPlaceOfDiscard has changed then updated discarded tabs
        if (updateSuspendInPlaceOfDiscard && gsUtils.isDiscardedTab(tab)) {
          gsTabDiscardManager.handleDiscardedUnsuspendedTab(tab); //async. unhandled promise.
          //note: this may cause the tab to suspend
        }

        //if we aren't resetting the timer on this tab, then check to make sure it does not have an expired timer
        //should always be caught by tests above, but we'll check all tabs anyway just in case
        // if (!updateSuspendTime) {
        //     gsMessages.sendRequestInfoToContentScript(tab.id, function (err, tabInfo) { // unhandled error
        //         await tgs.calculateTabStatus(tab, tabInfo, function (tabStatus) {
        //             if (tabStatus === STATUS_NORMAL && tabInfo && tabInfo.timerUp && (new Date(tabInfo.timerUp)) < new Date()) {
        //                 gsUtils.error(tab.id, 'Tab has an expired timer!', tabInfo);
        //                 gsMessages.sendUpdateToContentScriptOfTab(tab, true, false); // async. unhandled error
        //             }
        //         });
        //     });
        // }
      };
    });

    // Context-menu rebuilds on an ADD_CONTEXT change are handled entirely by
    // background.js's own chrome.storage.onChanged listener on the gsSettings blob now,
    // not from here. This function runs in every context that loads gsUtils.js, Options
    // page included, each with its own separate tgs.js module instance -- calling
    // tgs.rebuildContextMenu() directly from a non-service-worker context, or messaging
    // the service worker to do it, both broke down for an Options page opened in an
    // incognito window under "incognito": "split": chrome.runtime.sendMessage() from
    // there can only ever reach the incognito instance's own service worker, whose
    // rebuildContextMenu() no-ops for incognito by design, never the regular profile's
    // (Codex review round 2, PR #500). gsSettings itself lives in chrome.storage.local,
    // which -- unlike chrome.storage.sync or a runtime message -- is not partitioned by
    // that split (see the log-buffer migration note above), so the regular service
    // worker's own listener on it is reached by a write from either instance, uniformly.

    //if screenshot preferences have changed then update the queue parameters
    if (
      gsUtils.contains(changedSettingKeys, gsStorage.SCREEN_CAPTURE) ||
      gsUtils.contains(changedSettingKeys, gsStorage.SCREEN_CAPTURE_FORCE)
    ) {
      gsTabSuspendManager.initAsPromised(); //async. unhandled promise
    }
  },

  getWindowFromSession(windowId, session) {
    let window = false;
    session.windows.some((curWindow) => {
      //leave this as a loose matching as sometimes it is comparing strings. other times ints
      if (curWindow.id == windowId) {
        window = curWindow;
        return true;
      }
    });
    return window;
  },

  // Drops the tabs a session cannot restore: this extension's own pages, and suspended
  // entries whose original url getOriginalUrl() refuses (forged, or from a scheme that is
  // no longer suspendable). Without the second half those would become blank tabs on
  // restore and dead rows on the recovery page.
  removeInternalUrlsFromSession(session) {
    if (!session?.windows) { return; }
    for (let i = session.windows.length - 1; i >= 0; i--) {
      const curWindow = session.windows[i];
      for (let j = curWindow.tabs.length - 1; j >= 0; j--) {
        const curTab = curWindow.tabs[j];
        const unrecoverable = gsUtils.isSuspendedTab(curTab) && gsUtils.getOriginalUrl(curTab.url) === '';
        if (gsUtils.isInternalTab(curTab) || unrecoverable) {
          curWindow.tabs.splice(j, 1);
        }
      }
      if (curWindow.tabs.length === 0) {
        session.windows.splice(i, 1);
      }
    }
  },

  getSimpleDate(date) {
    const d = new Date(date);
    return (
      `${(`0${  d.getDate()}`).slice(-2)
      }-${
        (`0${  d.getMonth() + 1}`).slice(-2)
      }-${
        d.getFullYear()
      } ${
        (`0${  d.getHours()}`).slice(-2)
      }:${
        (`0${  d.getMinutes()}`).slice(-2)}`
    );
  },

  getHumanDate(date) {
    const monthNames = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'],
      d = new Date(date),
      currentDate = d.getDate(),
      currentMonth = d.getMonth(),
      currentYear = d.getFullYear(),
      currentHours = d.getHours(),
      currentMinutes = d.getMinutes();

    const AMPM = currentHours >= 12 ? 'pm' : 'am';
    const hoursString = currentHours % 12 || 12;
    const minutesString = (`0${  currentMinutes}`).slice(-2);

    return ( `${currentDate} ${monthNames[currentMonth]} ${currentYear} ${hoursString}:${minutesString}${AMPM}`);
  },

  debounce(func, wait) {
    let timeout;
    return () => {
      const context = this,
        args = arguments;
      const later = function() {
        timeout = null;
        func.apply(context, args);
      };
      clearTimeout(timeout);
      timeout = setTimeout(later, wait);
    };
  },

  async setTimeout(timeout) {
    return new Promise((resolve) => {
      setTimeout(resolve, timeout);
    });
  },

  executeWithRetries: async ( promiseFn, fnArgsArray, maxRetries, retryWaitTime ) => {
    const retryFn = async (retries) => {
      try {
        return await promiseFn(...fnArgsArray);
      }
      catch (e) {
        if (retries >= maxRetries) {
          gsUtils.warning('gsUtils', 'Max retries exceeded');
          return Promise.reject(e);
        }
        retries += 1;
        await gsUtils.setTimeout(retryWaitTime);
        return await retryFn(retries);
      }
    };
    return await retryFn(0);
  },
};

// Every page (and the service worker) gets its own module instance and therefore its own
// copy of gsUtils.captureLogs — restoring the persisted flag only in background.js (as
// this used to do) meant every other context's warning()/log() calls never buffered
// anything even with captureLogs enabled, since each of those contexts' own captureLogs
// stayed at the hardcoded false default. Restoring it here instead of duplicating this
// in every page's own script covers all of them, including the service worker itself,
// with one copy of the logic. Runs on every module load (not just once per browser
// session), since the service worker's own in-memory flag also resets on every recycle.
if (typeof chrome !== 'undefined' && chrome.storage) {
  chrome.storage.local.get(['gsCaptureVerbose'], (result) => {
    if (result.gsCaptureVerbose) gsUtils.captureLogs = true;
  });
  // The above only covers this module instance's state at load time. Toggling captureLogs
  // on the debug page only messages the service worker directly (background.js's
  // 'setCaptureLogs' case); it doesn't reach any options/suspended/etc. page already open
  // at the time, which would otherwise keep whatever value it loaded with until reloaded.
  // Every context already has a storage listener available for free, so keeping every
  // instance in sync live is just reading the new value here instead of also having to
  // route a message to every possible open page.
  chrome.storage.onChanged.addListener((changes, areaName) => {
    if (areaName === 'local' && 'gsCaptureVerbose' in changes) {
      gsUtils.captureLogs = !!changes.gsCaptureVerbose.newValue;
    }
  });
}
