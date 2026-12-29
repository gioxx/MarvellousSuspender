// @ts-check
import  { createAsyncLock }       from './gsAsyncLock.js';
import  { gsChrome }              from './gsChrome.js';
import  { gsMascot }              from './gsMascot.js';
import  { gsMessages }            from './gsMessages.js';
import  { gsSession }             from './gsSession.js';
import  { gsStorage }             from './gsStorage.js';
import  { gsTabSuspendManager }   from './gsTabSuspendManager.js';
import  { gsTabCheckManager }     from './gsTabCheckManager.js';
import  { gsTabDiscardManager }   from './gsTabDiscardManager.js';
import  { gsUtils }               from './gsUtils.js';

export const tgs = (function() {

  const ICON_SUSPENSION_ACTIVE = {
    '16': '/img/ic_suspendy_16x16.png',
    '32': '/img/ic_suspendy_32x32.png',
  };
  const ICON_SUSPENSION_PAUSED = {
    '16': '/img/ic_suspendy_16x16_paused.png',
    '32': '/img/ic_suspendy_32x32_paused.png',
  };

  // Suspended tab props
  const STATE_TEMP_WHITELIST_ON_RELOAD = 'whitelistOnReload';
  const STATE_DISABLE_UNSUSPEND_ON_RELOAD = 'disableUnsuspendOnReload';
  const STATE_INITIALISE_SUSPENDED_TAB = 'initialiseSuspendedTab';
  const STATE_UNLOADED_URL = 'unloadedUrl';
  const STATE_HISTORY_URL_TO_REMOVE = 'historyUrlToRemove';
  const STATE_SET_AUTODISCARDABLE = 'setAutodiscardable';
  const STATE_SUSPEND_REASON = 'suspendReason'; // 1=auto-suspend, 2=manual-suspend, 3=discarded
  const STATE_SCROLL_POS = 'scrollPos';

  const focusDelay = 500;


  let _sessionSaveTimer;
  let _newTabFocusTimer;
  let _newWindowFocusTimer;


  function getCurrentlyActiveTab(callback) {
    // wrap this in an anonymous async function so we can use await
    (async function() {
      const currentWindowActiveTabs = await gsChrome.tabsQuery({ active: true, currentWindow: true });
      if (currentWindowActiveTabs.length > 0) {
        callback(currentWindowActiveTabs[0]);
        return;
      }

      // Fallback on chrome.windows.getLastFocused
      const lastFocusedWindow = await gsChrome.windowsGetLastFocused();
      if (lastFocusedWindow) {
        const lastFocusedWindowActiveTabs = await gsChrome.tabsQuery({ active: true, windowId: lastFocusedWindow.id });
        if (lastFocusedWindowActiveTabs.length > 0) {
          callback(lastFocusedWindowActiveTabs[0]);
          return;
        }
      }

      // Fallback on gsCurrentStationaryWindowId
      const gsCurrentStationaryWindowId = await gsStorage.getStorageJSON('session', 'gsCurrentStationaryWindowId');
      if (gsCurrentStationaryWindowId) {
        const currentStationaryWindowActiveTabs = await gsChrome.tabsQuery({ active: true, windowId: gsCurrentStationaryWindowId });
        if (currentStationaryWindowActiveTabs.length > 0) {
          callback(currentStationaryWindowActiveTabs[0]);
          return;
        }

        // Fallback on currentStationaryTabId
        const currentStationaryTabId = (await getCurrentStationaryTabIdByWindowId())[gsCurrentStationaryWindowId];
        if (currentStationaryTabId) {
          const currentStationaryTab = await gsChrome.tabsGet( currentStationaryTabId );
          if (currentStationaryTab !== null) {
            callback(currentStationaryTab);
            return;
          }
        }
      }
      callback(null);
    })();
  }

  // NOTE: Stationary here means has had focus for more than focusDelay ms
  // So it may not necessarily have the tab.active flag set to true
  async function isCurrentStationaryTab(tab) {
    if (tab.windowId !== await gsStorage.getStorageJSON('session', 'gsCurrentStationaryWindowId')) {
      return false;
    }
    var lastStationaryTabIdForWindow = (await getCurrentStationaryTabIdByWindowId())[tab.windowId];
    if (lastStationaryTabIdForWindow) {
      return tab.id === lastStationaryTabIdForWindow;
    }
    else {
      // fallback on active flag
      return tab.active;
    }
  }

  async function isCurrentFocusedTab(tab) {
    if (tab.windowId !== await gsStorage.getStorageJSON('session', 'gsCurrentFocusedWindowId')) {
      return false;
    }
    var currentFocusedTabIdForWindow = (await getCurrentFocusedTabIdByWindowId())[tab.windowId];
    if (currentFocusedTabIdForWindow) {
      return tab.id === currentFocusedTabIdForWindow;
    }
    else {
      // fallback on active flag
      return tab.active;
    }
  }

  async function isCurrentActiveTab(tab) {
    const activeTabIdForWindow = (await getCurrentFocusedTabIdByWindowId())[tab.windowId];
    if (activeTabIdForWindow) {
      return tab.id === activeTabIdForWindow;
    }
    else {
      // fallback on active flag
      return tab.active;
    }
  }

  function whitelistHighlightedTab(includePath) {
    includePath = includePath || false;
    getCurrentlyActiveTab(async (activeTab) => {
      if (activeTab) {
        if (gsUtils.isSuspendedTab(activeTab)) {
          const url = gsUtils.getRootUrl(
            gsUtils.getOriginalUrl(activeTab.url),
            includePath,
            false,
          );
          await gsUtils.saveToWhitelist(url);
          await unsuspendTab(activeTab);
        }
        else if (gsUtils.isNormalTab(activeTab)) {
          const url = gsUtils.getRootUrl(activeTab.url, includePath, false);
          await gsUtils.saveToWhitelist(url);
          calculateTabStatus(activeTab, null, (status) => {
            setIconStatus(status, activeTab.id);
          });
        }
      }
    });
  }

  function unwhitelistHighlightedTab(callback) {
    getCurrentlyActiveTab((activeTab) => {
      if (activeTab) {
        gsUtils.removeFromWhitelist(activeTab.url).then(() => {
          calculateTabStatus(activeTab, null, (status) => {
            setIconStatus(status, activeTab.id);
            if (callback) callback(status);
          });
        });
      }
      else {
        if (callback) callback(gsUtils.STATUS_UNKNOWN);
      }
    });
  }

  function requestToggleTempWhitelistStateOfHighlightedTab(callback) {
    getCurrentlyActiveTab(async (activeTab) => {
      if (!activeTab) {
        if (callback) callback(gsUtils.STATUS_UNKNOWN);
        return;
      }
      if (gsUtils.isSuspendedTab(activeTab)) {
        await unsuspendTab(activeTab);
        if (callback) callback(gsUtils.STATUS_UNKNOWN);
        return;
      }
      if (!gsUtils.isNormalTab(activeTab, true)) {
        if (callback) callback(gsUtils.STATUS_UNKNOWN);
        return;
      }

      calculateTabStatus(activeTab, null, (status) => {
        if (
          status === gsUtils.STATUS_ACTIVE ||
          status === gsUtils.STATUS_NORMAL
        ) {
          setTempWhitelistStateForTab(activeTab, callback);
        }
        else if (
          status === gsUtils.STATUS_TEMPWHITELIST ||
          status === gsUtils.STATUS_FORMINPUT
        ) {
          unsetTempWhitelistStateForTab(activeTab, callback);
        }
        else {
          if (callback) callback(status);
        }
      });
    });
  }

  function setTempWhitelistStateForTab(tab, callback) {
    gsMessages.sendTemporaryWhitelistToContentScript(tab.id, (
      error,
      response,
    ) => {
      if (error) {
        gsUtils.warning( tab.id, 'tgs', 'setTempWhitelistStateForTab', 'Failed to sendTemporaryWhitelistToContentScript', error );
      }
      var contentScriptStatus =
        response && response.status ? response.status : null;
      calculateTabStatus(tab, contentScriptStatus, (newStatus) => {
        setIconStatus(newStatus, tab.id);
        //This is a hotfix for issue #723
        if (newStatus === 'tempWhitelist' && tab.autoDiscardable) {
          chrome.tabs.update(tab.id, {
            autoDiscardable: false,
          });
        }
        if (callback) callback(newStatus);
      });
    });
  }

  function unsetTempWhitelistStateForTab(tab, callback) {
    gsMessages.sendUndoTemporaryWhitelistToContentScript(tab.id, (
      error,
      response,
    ) => {
      if (error) {
        gsUtils.warning( tab.id, 'tgs', 'unsetTempWhitelistStateForTab', 'Failed to sendUndoTemporaryWhitelistToContentScript', error );
      }
      var contentScriptStatus =
        response && response.status ? response.status : null;
      calculateTabStatus(tab, contentScriptStatus, (newStatus) => {
        setIconStatus(newStatus, tab.id);
        //This is a hotfix for issue #723
        if (newStatus !== 'tempWhitelist' && !tab.autoDiscardable) {
          chrome.tabs.update(tab.id, {
            //async
            autoDiscardable: true,
          });
        }
        if (callback) callback(newStatus);
      });
    });
  }

  function openLinkInSuspendedTab(parentTab, linkedUrl) {
    //imitate chromes 'open link in new tab' behaviour in how it selects the correct index
    chrome.tabs.query({ windowId: chrome.windows.WINDOW_ID_CURRENT }, (tabs) => {
      var newTabIndex = parentTab.index + 1;
      var nextTab = tabs[newTabIndex];
      while (nextTab && nextTab.openerTabId === parentTab.id) {
        newTabIndex++;
        nextTab = tabs[newTabIndex];
      }
      var newTabProperties = {
        url: linkedUrl,
        index: newTabIndex,
        openerTabId: parentTab.id,
        active: false,
      };
      chrome.tabs.create(newTabProperties, (tab) => {
        gsTabSuspendManager.queueTabForSuspension(tab, 1, { waitForLoad: true });
      });
    });
  }

  function toggleSuspendedStateOfHighlightedTab() {
    getCurrentlyActiveTab(async (activeTab) => {
      if (activeTab) {
        if (gsUtils.isSuspendedTab(activeTab)) {
          await unsuspendTab(activeTab);
        }
        else {
          gsTabSuspendManager.queueTabForSuspension(activeTab, 1);
        }
      }
    });
  }

  function suspendHighlightedTab() {
    getCurrentlyActiveTab((activeTab) => {
      if (activeTab) {
        gsTabSuspendManager.queueTabForSuspension(activeTab, 1);
      }
    });
  }

  function unsuspendHighlightedTab() {
    getCurrentlyActiveTab(async (activeTab) => {
      if (activeTab && gsUtils.isSuspendedTab(activeTab)) {
        await unsuspendTab(activeTab);
      }
    });
  }

  function suspendAllTabs(force) {
    const forceLevel = force ? 1 : 2;
    getCurrentlyActiveTab((activeTab) => {
      if (!activeTab) {
        gsUtils.warning( 'tgs', 'suspendAllTabs', 'Could not determine currently active window.' );
        return;
      }
      chrome.windows.get(activeTab.windowId, { populate: true }, (curWindow) => {
        for (const tab of curWindow.tabs ?? []) {
          if (!tab.active) {
            gsTabSuspendManager.queueTabForSuspension(tab, forceLevel);
          }
        }
      });
    });
  }

  function suspendAllTabsInAllWindows(force) {
    const forceLevel = force ? 1 : 2;
    chrome.tabs.query({}, (tabs) => {
      for (const tab of tabs) {
        gsTabSuspendManager.queueTabForSuspension(tab, forceLevel);
      }
    });
  }

  // Cancels every suspension still queued for the tabs of the query, and returns those tabs as
  // they are after it. All are cancelled before anything else is awaited: the queue suspends
  // more tabs during every await, and a tab read before that would still look awake (#633).
  // A suspension that was past cancelling is seen by the second read, at the latest as the
  // url the tab is navigating to: that one is given as the tab's url, for unsuspendTab().
  async function cancelSuspensionOfTabs(queryInfo) {
    for (const tab of await gsChrome.tabsQuery(queryInfo)) {
      gsTabSuspendManager.unqueueTabForSuspension(tab);
    }
    const tabs = await gsChrome.tabsQuery(queryInfo);
    return tabs.map((tab) => gsUtils.isSuspendedUrl(tab.pendingUrl) ? { ...tab, url: tab.pendingUrl } : tab);
  }

  function unsuspendAllTabs() {
    getCurrentlyActiveTab(async (activeTab) => {
      if (!activeTab) {
        gsUtils.warning( 'tgs', 'unsuspendAllTabs', 'Could not determine currently active window.' );
        return;
      }
      for (const tab of await cancelSuspensionOfTabs({ windowId: activeTab.windowId })) {
        if (gsUtils.isSuspendedTab(tab)) {
          await unsuspendTab(tab);
        }
        else if (gsUtils.isNormalTab(tab) && !tab.active) {
          await resetAutoSuspendTimerForTab(tab);
        }
      }
    });
  }

  function unsuspendAllTabsInAllWindows() {
    chrome.windows.getLastFocused({}, async (currentWindow) => {
      const tabs = await cancelSuspensionOfTabs({});
      // Because of the way that unsuspending steals window focus, we defer the suspending of tabs in the
      // current window until last
      var deferredTabs = [];
      for (const tab of tabs) {
        if (gsUtils.isSuspendedTab(tab)) {
          if (tab.windowId === currentWindow.id) {
            deferredTabs.push(tab);
          }
          else {
            await unsuspendTab(tab);
          }
        }
        else if (gsUtils.isNormalTab(tab)) {
          await resetAutoSuspendTimerForTab(tab);
        }
      }
      for (const tab of deferredTabs) {
        await unsuspendTab(tab);
      }
    });
  }

  function unsuspendWhitelistedTabs() {
    chrome.windows.getLastFocused({}, (currentWindow) => {
      const currentWindowId = currentWindow?.id;
      gsUtils.log('tgs', 'unsuspendWhitelistedTabs currentWindow', currentWindowId);
      chrome.tabs.query({}, async (tabs) => {
        const whitelist = await gsStorage.getOption(gsStorage.WHITELIST);
        gsUtils.log('tgs', 'unsuspendWhitelistedTabs tabs total', tabs.length, 'whitelist', JSON.stringify(whitelist));
        var deferredTabs = [];
        for (const tab of tabs) {
          if (!gsUtils.isSuspendedTab(tab)) continue;
          const originalUrl = gsUtils.getOriginalUrl(tab.url);
          const isWhitelisted = originalUrl ? gsUtils.checkSpecificWhiteList(originalUrl, whitelist) : false;
          gsUtils.log(tab.id, 'unsuspendWhitelistedTabs check', originalUrl, 'whitelisted:', isWhitelisted);
          if (!originalUrl || !isWhitelisted) continue;
          gsTabSuspendManager.unqueueTabForSuspension(tab);
          if (tab.windowId === currentWindowId) {
            deferredTabs.push(tab);
          } else {
            await unsuspendTab(tab);
          }
        }
        gsUtils.log('tgs', 'unsuspendWhitelistedTabs deferred', deferredTabs.length);
        for (const tab of deferredTabs) {
          await unsuspendTab(tab);
        }
      });
    });
  }

  function forceSuspendAlwaysListedTabs() {
    chrome.tabs.query({}, async (tabs) => {
      const alwaysList = await gsStorage.getOption(gsStorage.ALWAYS_SUSPEND_LIST);
      gsUtils.log('tgs', 'forceSuspendAlwaysListedTabs tabs total', tabs.length, 'alwaysList', JSON.stringify(alwaysList));
      for (const tab of tabs) {
        if (gsUtils.isSuspendedTab(tab)) continue;
        const isListed = gsUtils.checkSpecificAlwaysSuspendList(tab.url, alwaysList);
        gsUtils.log(tab.id, 'forceSuspendAlwaysListedTabs check', tab.url, 'listed:', isListed);
        if (!isListed) continue;
        gsTabSuspendManager.queueTabForSuspension(tab, 1);
      }
    });
  }

  function suspendSelectedTabs() {
    chrome.tabs.query(
      { highlighted: true, lastFocusedWindow: true },
      (selectedTabs) => {
        for (const tab of selectedTabs) {
          gsTabSuspendManager.queueTabForSuspension(tab, 1);
        }
      },
    );
  }

  function unsuspendSelectedTabs() {
    chrome.tabs.query({ highlighted: true, lastFocusedWindow: true }, (selectedTabs) => {
      selectedTabs.forEach((tab) => {
        gsTabSuspendManager.unqueueTabForSuspension(tab);
        if (gsUtils.isSuspendedTab(tab)) {
          unsuspendTab(tab);
        }
      });
    });
  }

  async function suspendTabGroup(tab) {
    if (!tab || typeof tab.groupId !== 'number' || tab.groupId === chrome.tabGroups.TAB_GROUP_ID_NONE) {
      return;
    }
    // #133: a protected group goes through the same eligibility check as the timer, so both
    // paths agree on what wins, the always-suspend list included
    const protectedGroup = (await gsStorage.getOption(gsStorage.IGNORE_GROUPED_TABS))
      ? true
      : await gsUtils.isProtectedTabGroupTab(tab);
    const groupTabs = await gsChrome.tabsQuery({ groupId: tab.groupId });
    for (const groupTab of groupTabs) {
      // forceLevel 2 for the rest of the group, not 1: this suspends every tab in the
      // group in one go, not just the one the user acted on, so whitelist/pinned/audible/
      // active-tab/form-input protections must still apply to the tabs swept up by the
      // group action. The acted-on tab itself stays at forceLevel 1 (matching the
      // single-tab/selected-tabs force-suspend actions): level 2 unconditionally rejects
      // the active tab, so if the user explicitly triggered this on the active tab (e.g.
      // via the keyboard shortcut), it would otherwise never get suspended at all.
      gsTabSuspendManager.queueTabForSuspension(groupTab, groupTab.id === tab.id && !protectedGroup ? 1 : 2);
    }
  }

  function unsuspendTabGroup(tab) {
    if (!tab || typeof tab.groupId !== 'number' || tab.groupId === chrome.tabGroups.TAB_GROUP_ID_NONE) {
      return;
    }
    chrome.tabs.query({ groupId: tab.groupId }, (groupTabs) => {
      groupTabs.forEach((groupTab) => {
        gsTabSuspendManager.unqueueTabForSuspension(groupTab);
        if (gsUtils.isSuspendedTab(groupTab)) {
          unsuspendTab(groupTab);
        }
      });
    });
  }

  // The counterpart to suspendTabGroup()/unsuspendTabGroup() above, for the ungrouped tabs of
  // the window the action was triggered from (#133). TAB_GROUP_ID_NONE is the selection here
  // rather than an early-exit guard, so unlike the group actions these stay meaningful when
  // triggered from a grouped tab. The windowId guard is load-bearing: chrome.tabs.query()
  // treats an undefined windowId as "not specified" and would widen the sweep to every window.
  function suspendUngroupedTabs(tab) {
    if (!tab || typeof tab.windowId !== 'number') {
      return;
    }
    chrome.tabs.query(
      { windowId: tab.windowId, groupId: chrome.tabGroups.TAB_GROUP_ID_NONE },
      (ungroupedTabs) => {
        for (const ungroupedTab of ungroupedTabs) {
          // Mixed forceLevel for the same reasons as suspendTabGroup() above: level 2 for the
          // tabs swept up by the bulk action, level 1 only for the tab the user acted on.
          gsTabSuspendManager.queueTabForSuspension(ungroupedTab, ungroupedTab.id === tab.id ? 1 : 2);
        }
      },
    );
  }

  function unsuspendUngroupedTabs(tab) {
    if (!tab || typeof tab.windowId !== 'number') {
      return;
    }
    chrome.tabs.query(
      { windowId: tab.windowId, groupId: chrome.tabGroups.TAB_GROUP_ID_NONE },
      (ungroupedTabs) => {
        ungroupedTabs.forEach((ungroupedTab) => {
          gsTabSuspendManager.unqueueTabForSuspension(ungroupedTab);
          if (gsUtils.isSuspendedTab(ungroupedTab)) {
            unsuspendTab(ungroupedTab);
          }
        });
      },
    );
  }

  // Per group id, the last named key it wore, so a group whose title is cleared is still
  // matched by it (#133). Session storage: none of this is meant to outlive the browser.
  const TAB_GROUP_KEYS_BY_ID = 'gsTabGroupKeysById';

  // The incognito worker never writes here: it shares both stores under "split", and a title
  // from an incognito window must not reach them or chrome.storage.sync. Reads stand.
  const IS_INCOGNITO_CONTEXT = chrome.extension.inIncognitoContext;

  // Chrome does not await an async listener, so overlapping onUpdated chains each
  // read-modify-write the list and can drop an entry outright. Every write goes through this
  // chain. Underscore-prefixed bodies below assume it is held; reads deliberately skip it.
  // Not gsStorage.js's settings lock: the list writes take that one while holding this one,
  // so on a shared chain they would queue behind themselves and never run.
  const withTabGroupLock = createAsyncLock();

  // A browser restart, or an extension reload or update, leaves the cache empty until the
  // worker seeds it. The first caller that needs it starts the seed if init has not yet
  // (#501), and nothing waits for the seed on a timer:
  // - a caller that then takes the lock, a group event or a toggle, is queued behind the
  //   seed, so it reads the seeded cache however long the lock is held ahead of both;
  // - a read has nothing to wait for: the seed only records groups that have a name, a named
  //   group is matched by its live name, and the one entry a read can use, an untitled
  //   group's last name, was recorded earlier in the session or not at all.
  // A page context never seeds.
  const IS_PAGE_CONTEXT = typeof ServiceWorkerGlobalScope === 'undefined';
  let _cacheSeeding = null;

  function _startSeedingCache() {
    if (!IS_PAGE_CONTEXT) {
      // the seed's own calls resolve on error; this only keeps a rejection from going
      // unhandled until init awaits the same promise
      initTabGroupKeyCache().catch(() => {});
    }
  }

  // Resolve-on-error like the gsChrome wrappers: initTabGroupKeyCache() is awaited from
  // background.js's init executor, which has no reject arm, so a rejection would strand
  // startup. A lost read is a cold record and a lost write over-protects, both survivable.
  async function _getTabGroupKeyCache() {
    try {
      const result = await chrome.storage.session.get([TAB_GROUP_KEYS_BY_ID]);
      return result[TAB_GROUP_KEYS_BY_ID] ?? {};
    }
    catch (e) {
      gsUtils.warning('tgs', 'could not read the tab group key cache', e);
      return {};
    }
  }

  async function _setTabGroupKeyCache(cache) {
    try {
      await chrome.storage.session.set({ [TAB_GROUP_KEYS_BY_ID]: cache });
    }
    catch (e) {
      gsUtils.warning('tgs', 'could not write the tab group key cache', e);
    }
  }

  function _lastTabGroupKey(cache, groupId) {
    return typeof cache[groupId] === 'string' ? cache[groupId] : null;
  }

  async function _rememberTabGroupKey(groupId, groupKey) {
    if (IS_INCOGNITO_CONTEXT || groupKey === null) {
      return;
    }
    const cache = await _getTabGroupKeyCache();
    if (cache[groupId] !== groupKey) {
      cache[groupId] = groupKey;
      await _setTabGroupKeyCache(cache);
    }
  }

  // read-only, so it does not take the lock
  async function getLastTabGroupKey(groupId) {
    _startSeedingCache();
    return _lastTabGroupKey(await _getTabGroupKeyCache(), groupId);
  }

  // Seeds the mapping for groups that already existed, so an extension reload mid-session
  // does not lose them. Once per worker: init and the first caller that needs the cache
  // share one run, whichever of them starts it.
  function initTabGroupKeyCache() {
    if (_cacheSeeding) {
      return _cacheSeeding;
    }
    if (IS_INCOGNITO_CONTEXT) {
      _cacheSeeding = Promise.resolve();
      return _cacheSeeding;
    }
    _cacheSeeding = withTabGroupLock(async () => {
      const groups = await gsChrome.tabGroupsGetAll();
      const cache = await _getTabGroupKeyCache();
      let changed = false;
      for (const group of groups) {
        const groupKey = gsUtils.getTabGroupKey(group);
        // Merge, never replace: this also runs on the worker restart an onUpdated triggers,
        // and overwriting would discard the pre-rename key that handler reads.
        if (groupKey !== null && _lastTabGroupKey(cache, group.id) === null) {
          cache[group.id] = groupKey;
          changed = true;
        }
      }
      if (changed) {
        await _setTabGroupKeyCache(cache);
      }
    });
    return _cacheSeeding;
  }

  // for a group that arrives already named: a reopened saved group, or another extension
  async function handleTabGroupCreated(group) {
    const groupKey = gsUtils.getTabGroupKey(group);
    if (IS_INCOGNITO_CONTEXT || groupKey === null) {
      return;
    }
    _startSeedingCache();
    await withTabGroupLock(() => _rememberTabGroupKey(group.id, groupKey));
  }

  // Not debounced. An earlier revision waited 700ms for the group to settle, and a worker
  // teardown inside that window dropped the rename for good. A burst collapses anyway, the
  // live group being resolved inside the lock.
  async function handleTabGroupUpdated(group) {
    if (IS_INCOGNITO_CONTEXT) {
      return;
    }
    _startSeedingCache();
    await withTabGroupLock(() => _applyTabGroupUpdate(group.id));
    refreshNeverSuspendGroupMenuItems();
  }

  async function _applyTabGroupUpdate(groupId) {
    const oldGroupKey = _lastTabGroupKey(await _getTabGroupKeyCache(), groupId);
    // resolve the group rather than trust the event payload, which can be behind by now
    const liveGroup = await gsChrome.tabGroupsGet(groupId);
    if (!liveGroup) {
      // dissolved before this ran; onRemoved prunes the cache
      return;
    }
    const newGroupKey = gsUtils.getTabGroupKey(liveGroup);
    if (newGroupKey === null || newGroupKey === oldGroupKey) {
      // A cleared title is not followed, since a bare colour would match every untitled group
      // of it; the group keeps its last name. Collapse/expand lands here too.
      return;
    }
    await _rememberTabGroupKey(groupId, newGroupKey);
    if (oldGroupKey === null) {
      return;
    }
    // Move, don't copy: a leftover old key brought a turned-off exemption back after a restart.
    // The accepted #133 collision, both ways: a group wearing the old name loses the exemption,
    // one wearing the new name gains it, as any group renamed onto a listed name does.
    if (await _replaceTabGroupKey(oldGroupKey, newGroupKey)) {
      gsUtils.log('tgs', 'tab group renamed, moved exemption from', oldGroupKey, 'to', newGroupKey);
    }
  }

  function handleTabGroupRemoved(group) {
    if (IS_INCOGNITO_CONTEXT) {
      return Promise.resolve();
    }
    return withTabGroupLock(async () => {
      const cache = await _getTabGroupKeyCache();
      if (cache[group.id] === undefined) {
        return;
      }
      delete cache[group.id];
      await _setTabGroupKeyCache(cache);
    });
  }

  // Nothing else brings open tabs back in line. All tabs at once, since each step touches only
  // its own tab's alarm and state. That is no heavier on page loads (#282): unsuspendTab()
  // resolves when the navigation starts, not when the page has loaded, so awaiting it tab by
  // tab never staggered the loads, it only held the lock longer.
  async function _reconcileTabGroupTabs(groupKey, exempt) {
    // like every other writer here: nothing was saved in incognito, so change no tabs either
    if (IS_INCOGNITO_CONTEXT) {
      return;
    }
    const groups = await gsChrome.tabGroupsGetAll();
    const cache = await _getTabGroupKeyCache();
    const matchingGroups = groups.filter(
      (group) => gsUtils.resolveTabGroupKey(group, _lastTabGroupKey(cache, group.id)) === groupKey,
    );
    const groupTabs = (await Promise.all(
      matchingGroups.map((group) => gsChrome.tabsQuery({ groupId: group.id })),
    )).flat();
    const steps = groupTabs.map(async (groupTab) => {
      if (exempt) {
        gsTabSuspendManager.unqueueTabForSuspension(groupTab);
        if (gsUtils.isSuspendedTab(groupTab)) {
          await unsuspendTab(groupTab);
        }
      }
      else if (gsUtils.isNormalTab(groupTab, true)) {
        await resetAutoSuspendTimerForTab(groupTab);
      }
    });
    // every step settles before the lock is released, and the first failure in tab order still
    // reaches the caller, as it did from the loop
    const results = await Promise.allSettled(steps);
    const failure = results.find((result) => result.status === 'rejected');
    if (failure) {
      throw failure.reason;
    }
    setIconStatusForActiveTab();
  }

  // Both list writers below decide and compute on the list as stored, via updateOptionAndSync().
  // Built from a getOption() snapshot instead, a write put the older list back over a change
  // synced from another device in between (#501).

  // Adds or removes the whole key a gesture points at.
  async function _setTabGroupNeverSuspend(groupKey, exempt) {
    if (IS_INCOGNITO_CONTEXT) {
      // an incognito group's title must not reach chrome.storage.sync
      gsUtils.warning('tgs', 'setTabGroupNeverSuspend', 'ignored in the incognito context', groupKey);
      return false;
    }
    const changed = await gsStorage.updateOptionAndSync(gsStorage.NEVER_SUSPEND_GROUPS, (list) => {
      const oldList = list ?? '';
      const listed = gsUtils.checkSpecificNeverSuspendGroups(groupKey, oldList);
      if (exempt ? listed : !listed) {
        return list;
      }
      return exempt
        ? gsUtils.cleanupTabGroupList([oldList, groupKey].join('\n'))
        : gsUtils.cleanupTabGroupList(
          oldList.split('\n').filter((item) => item.trim() !== groupKey).join('\n'),
        );
    });
    if (changed) {
      await _reconcileTabGroupTabs(groupKey, exempt);
    }
    return changed;
  }

  // One write, so a rename never leaves the list without either key, and only while the old
  // key is still on it. No reconcile: a rename is bookkeeping, and a pass would wake tabs
  // suspended by hand inside the group.
  async function _replaceTabGroupKey(oldKey, newKey) {
    if (IS_INCOGNITO_CONTEXT) {
      return false;
    }
    return gsStorage.updateOptionAndSync(gsStorage.NEVER_SUSPEND_GROUPS, (list) => {
      const oldList = list ?? '';
      if (!gsUtils.checkSpecificNeverSuspendGroups(oldKey, oldList)) {
        return list;
      }
      const kept = oldList.split('\n').filter((item) => item.trim() !== oldKey);
      return gsUtils.cleanupTabGroupList([...kept, newKey].join('\n'));
    });
  }

  // exactly one key, which is what an Options remove link means
  function setTabGroupNeverSuspend(groupKey, exempt) {
    return withTabGroupLock(() => _setTabGroupNeverSuspend(groupKey, exempt));
  }

  // The two context menu items name their direction instead of flipping whatever they find:
  // the tab strip pair acts on the right-clicked tab while any label can only be derived from
  // the active one, so a label that claimed which way it goes would be read off the wrong tab
  // whenever those differ. The 2g shortcut has no label to misread and stays a toggle.
  async function setNeverSuspendTabGroup(tab, exempt) {
    _startSeedingCache();
    return withTabGroupLock(() => _applyNeverSuspendTabGroup(tab, exempt));
  }

  async function toggleNeverSuspendTabGroup(tab) {
    _startSeedingCache();
    return withTabGroupLock(() => _applyNeverSuspendTabGroup(tab, null));
  }

  // exempt: true to protect, false to release, null to flip whichever way the group sits
  async function _applyNeverSuspendTabGroup(tab, requestedExempt) {
    // the suspend check's own answer, so the two cannot drift apart
    const { liveKey, groupKey, exempt: isExempt } = await gsUtils.getTabGroupExemption(tab);
    if (groupKey === null) {
      gsUtils.log('tgs', '_applyNeverSuspendTabGroup', 'ignored: tab is not in a named group');
      return;
    }
    // record it while the group id is in hand, so a later rename is followed from a cold cache
    await _rememberTabGroupKey(tab.groupId, liveKey);
    const exempt = requestedExempt === null ? !isExempt : requestedExempt;
    if (exempt === isExempt) {
      // both items are always offered, so the one naming the current state does nothing
      gsUtils.log('tgs', '_applyNeverSuspendTabGroup', 'ignored: already', exempt ? 'exempt' : 'suspendable', groupKey);
      return;
    }
    if (exempt && liveKey === null) {
      gsUtils.log('tgs', '_applyNeverSuspendTabGroup', 'ignored: name the group before exempting it');
      return;
    }
    // the name the group wears, or its last one when the title has been cleared
    await _setTabGroupNeverSuspend(groupKey, exempt);
  }

  // Page items only. chrome.contextMenus has no tooltip, so the reason the pair is unavailable
  // goes in the first one's label. The tab strip twins stay enabled: they act on the
  // right-clicked tab, and a state derived from the active one greyed them out on valid
  // targets, which a disabled item never lets you fix.
  const NEVER_SUSPEND_GROUP_MENU_ID = 'never_suspend_group';
  const ALLOW_SUSPENDING_GROUP_MENU_ID = 'allow_suspending_group';

  // Debounced, since the focus and group listeners fire in bursts, and only the latest run
  // applies its result. A timer lost to a worker teardown just skips a label update.
  let _menuRefreshTimer;
  let _menuRefreshRun = 0;
  function refreshNeverSuspendGroupMenuItems() {
    clearTimeout(_menuRefreshTimer);
    _menuRefreshTimer = setTimeout(_refreshNeverSuspendGroupMenuItems, 150);
  }

  // Never rejects: getCurrentlyActiveTab() takes a callback with no error path.
  async function _refreshNeverSuspendGroupMenuItems() {
    const run = ++_menuRefreshRun;
    try {
      if (IS_INCOGNITO_CONTEXT || !(await gsStorage.getOption(gsStorage.ADD_CONTEXT))) {
        return;
      }
      const activeTab = await new Promise((resolve) => {
        getCurrentlyActiveTab(resolve);
      });
      const { liveKey, groupKey } = await gsUtils.getTabGroupExemption(activeTab);
      if (run !== _menuRefreshRun) {
        return;
      }
      const named = liveKey !== null;
      // Only the first item carries the explanation: repeating it on both would say the same
      // thing twice, and "never suspend" is the one being reached for on an unnamed group.
      // release goes by the last known name, so an untitled group can still be released
      const updates = [
        [NEVER_SUSPEND_GROUP_MENU_ID, {
          enabled: named,
          title: named
            ? gsUtils.getMessage('js_context_never_suspend_group')
            : gsUtils.getMessage('js_context_never_suspend_group_unnamed'),
        }],
        [ALLOW_SUSPENDING_GROUP_MENU_ID, { enabled: groupKey !== null }],
      ];
      for (const [menuItemId, properties] of updates) {
        chrome.contextMenus.update(menuItemId, properties, () => {
          if (chrome.runtime.lastError) {
            // the item is gone: the context menu setting was turned off in between
            gsUtils.log('tgs', 'refreshNeverSuspendGroupMenuItems', chrome.runtime.lastError);
          }
        });
      }
    }
    catch (e) {
      gsUtils.warning('tgs', 'refreshNeverSuspendGroupMenuItems', e);
    }
  }

  function queueSessionTimer() {
    clearTimeout(_sessionSaveTimer);
    _sessionSaveTimer = setTimeout(() => {
      gsSession.updateCurrentSession(); //async
    }, 1000);
  }

  async function resetAutoSuspendTimerForTab(tab) {
    await clearAutoSuspendTimerForTabId(tab.id);

    let suspendTime = await gsStorage.getOption(gsStorage.SUSPEND_TIME);
    // A battery-specific timeout (#252) only kicks in when one is actually set and we
    // know for certain we're running unplugged — isCharging() returns undefined (not
    // false) both when navigator.getBattery is unavailable in this MV3 service worker
    // and before its initial promise resolves, so an explicit === false check is
    // required here; treating "unknown" as "unplugged" would apply the override while
    // still on AC.
    if ((await isCharging()) === false) {
      const suspendTimeOnBattery = await gsStorage.getOption(gsStorage.SUSPEND_TIME_ON_BATTERY);
      if (suspendTimeOnBattery !== '') {
        suspendTime = suspendTimeOnBattery;
      }
    }
    if (
      (await gsUtils.isProtectedActiveTab(tab)) ||
      isNaN(suspendTime) ||
      suspendTime <= 0
    ) {
      return;
    }

    const timeToSuspend = suspendTime * (1000 * 60);
    const when          = new Date().getTime() + timeToSuspend;

    chrome.alarms.create( String(tab.id), { when } )
      .catch((error) => {
        gsUtils.warning(tab.id, 'tgs', 'resetAutoSuspendTimerForTab', 'chrome alarm create failed', error);
      });

    gsUtils.log( tab.id, 'tgs', 'resetAutoSuspendTimerForTab', timeToSuspend, new Date(when) );
  }

  function resetAutoSuspendTimerForAllTabs() {
    gsUtils.log(0, 'tgs', 'resetAutoSuspendTimerForAllTabs');
    // Per-tab suspension alarms are named by tab id (a numeric string, see
    // alarmListener's `parseInt(alarm.name)` in background.js) — clear only those,
    // not chrome.alarms.clearAll(), which would also wipe the unrelated named
    // auto-backup/retry/news-feed alarms that this function has nothing to do with.
    chrome.alarms.getAll((alarms) => {
      for (const alarm of alarms) {
        if (/^\d+$/.test(alarm.name)) {
          chrome.alarms.clear(alarm.name);
        }
      }
    });
    chrome.tabs.query({}, async (tabs) => {
      for (const tab of tabs) {
        if (gsUtils.isNormalTab(tab)) {
          await resetAutoSuspendTimerForTab(tab);
        }
      }
    });
  }

  async function clearAutoSuspendTimerForTabId(tabId) {
    gsUtils.log(tabId, 'tgs', 'clearAutoSuspendTimerForTabId');
    return chrome.alarms.clear(String(tabId))
      .catch((error) => {});

  }

  async function getTabStatePropForTabId(tabId, prop) {
    const state = await getTabStateForTabId(tabId);
    const ret = state ? state[prop] : undefined;
    // gsUtils.log(tabId, 'tgs', 'getTabStatePropForTabId', prop, ret);
    return ret;
  }

  async function setTabStatePropForTabId(tabId, prop, value) {
    const state = (await getTabStateForTabId(tabId)) || {};
    state[prop] = value;
    // gsUtils.log(tabId, 'tgs', 'setTabStatePropForTabId', state);
    return gsStorage.saveTabState(tabId, state);
  }

  async function getTabStateForTabId(tabId) {
    const ret = await gsStorage.getTabState(tabId);
    // gsUtils.log(tabId, 'tgs', 'getTabStateForTabId', ret);
    return ret;
  }

  // async function saveTabStateForTabId(tabId, state) {
  //   gsUtils.log(tabId, 'saveTabStateForTabId');
  //   return gsStorage.saveTabState(tabId, state);
  // }

  async function deleteTabStateForTabId(tabId) {
    // gsUtils.log(tabId, 'deleteTabStateForTabId');
    await clearAutoSuspendTimerForTabId(tabId);
    return gsStorage.deleteTabState(tabId);
  }

  async function unsuspendTab(tab) {
    gsUtils.log(tab.id, 'unsuspendTab', tab.url);
    if (!gsUtils.isSuspendedTab(tab)) return;

    const dontRestoreScrollPos = await gsStorage.getOption(gsStorage.IGNORE_SCROLL_POS);
    const scrollPosition = dontRestoreScrollPos ? 'top' : gsUtils.getSuspendedScrollPosition(tab.url);
    await tgs.setTabStatePropForTabId(tab.id, tgs.STATE_SCROLL_POS, scrollPosition);

    const originalUrl = gsUtils.getOriginalUrl(tab.url);
    if (originalUrl) {
      // Reloading chrome.tabs.update causes a history item for the suspended tab
      // to be made in the tab history. We clean this up on tab updated hook
      await setTabStatePropForTabId(tab.id, tgs.STATE_HISTORY_URL_TO_REMOVE, tab.url);
      if (tab.autoDiscardable) {
        await setTabStatePropForTabId(tab.id, tgs.STATE_SET_AUTODISCARDABLE, tab.url);
      }
      // NOTE: Temporarily disable autoDiscardable, as there seems to be a bug
      // where discarded (and frozen?) suspended tabs will not unsuspend with
      // chrome.tabs.update if this is set to true. This gets unset again after tab
      // has reloaded via the STATE_SET_AUTODISCARDABLE flag.
      gsUtils.log(tab.id, 'Unsuspending tab via chrome.tabs.update');
      await chrome.tabs.update(tab.id, { url: originalUrl, autoDiscardable: false });
      return;
    }

    gsUtils.log(tab.id, 'Failed to execute unsuspend tab.');
  }

  function buildSuspensionToggleHotkey() {
    return new Promise((resolve) => {
      let printableHotkey = '';
      chrome.commands.getAll((commands) => {
        const toggleCommand = commands.find((o) => o.name === '1-suspend-tab');
        if (toggleCommand && toggleCommand.shortcut !== '') {
          printableHotkey = gsUtils.formatHotkeyString(toggleCommand.shortcut);
          resolve(printableHotkey);
        }
        else {
          resolve(null);
        }
      });
    });
  }

  /**
   * @param {chrome.tabs.Tab} tab
   * @param {string} url
   */
  function checkForTriggerUrls(tab, url) {
    if (gsUtils.isBrowserInternalURL(url, '://extensions/shortcuts')) {
      gsStorage.saveStorage('session', 'gsTriggerHotkeyUpdate', true);
    }
  }

  async function handleUnsuspendedTabStateChanged(tab, changeInfo) {
    if (
      !changeInfo.hasOwnProperty('status') &&
      !changeInfo.hasOwnProperty('audible') &&
      !changeInfo.hasOwnProperty('pinned') &&
      !changeInfo.hasOwnProperty('groupId') &&
      !changeInfo.hasOwnProperty('discarded')
    ) {
      return;
    }
    gsUtils.log( tab.id, 'unsuspended tab state changed, changeInfo', changeInfo );

    // Ensure we clear the STATE_UNLOADED_URL flag during load in case the
    // tab is suspended again before loading can finish (in which case on
    // suspended tab complete, the tab will reload again)
    if (
      changeInfo.hasOwnProperty('status') &&
      changeInfo.status === 'loading'
    ) {
      await setTabStatePropForTabId(tab.id, STATE_UNLOADED_URL, null);
    }

    // Check if tab has just been discarded
    if (changeInfo.hasOwnProperty('discarded') && changeInfo.discarded) {
      const existingSuspendReason = await getTabStatePropForTabId( tab.id, STATE_SUSPEND_REASON );
      if (existingSuspendReason && existingSuspendReason === 3) {
        // For some reason the discarded changeInfo gets called twice (chrome bug?)
        // As a workaround we use the suspend reason to determine if we've already
        // handled this discard
        //TODO: Report chrome bug
        return;
      }
      gsUtils.log( tab.id, 'Unsuspended tab has been discarded, Url', tab.url );
      await gsTabDiscardManager.handleDiscardedUnsuspendedTab(tab); //async. unhandled promise.

      // When a tab is discarded the tab id changes. We need up-to-date UNSUSPENDED
      // tabIds in the current session otherwise crash recovery will not work
      queueSessionTimer();
      return;
    }

    // Check if tab is queued for suspension
    const queuedTabDetails = gsTabSuspendManager.getQueuedTabDetails(tab);
    if (queuedTabDetails) {
      // Requeue tab to wake it from possible sleep. A job that is already running needs no
      // waking, and since #502 queueing it again parks a follow-up that would run a whole
      // second suspension after the first has replaced the tab
      if (!gsTabSuspendManager.isSuspensionInProgress(tab)) {
        delete queuedTabDetails.executionProps.refetchTab;
        gsTabSuspendManager.queueTabForSuspension( tab, queuedTabDetails.executionProps.forceLevel );
      }
      return;
    }

    let hasTabStatusChanged = false;

    // Check for change in tabs audible status
    if (changeInfo.hasOwnProperty('audible')) {
      const ignoreAudio = await gsStorage.getOption(gsStorage.IGNORE_AUDIO);
      //reset tab timer if tab has just finished playing audio
      if (!changeInfo.audible && ignoreAudio) {
        await resetAutoSuspendTimerForTab(tab);
      }
      hasTabStatusChanged = true;
    }
    if (changeInfo.hasOwnProperty('pinned')) {
      const ignorePinned = await gsStorage.getOption(gsStorage.IGNORE_PINNED);
      //reset tab timer if tab has become unpinned
      if (!changeInfo.pinned && ignorePinned) {
        await resetAutoSuspendTimerForTab(tab);
      }
      hasTabStatusChanged = true;
    }

    if (changeInfo.hasOwnProperty('groupId')) {
      const ignoreGroupedTabs = await gsStorage.getOption(gsStorage.IGNORE_GROUPED_TABS);
      //reset tab timer if tab has just left its group (#133). Read off tab rather than
      //changeInfo: a tab moved straight between groups fires this twice and is still grouped.
      if (!gsUtils.isTabInGroup(tab) && ignoreGroupedTabs) {
        await resetAutoSuspendTimerForTab(tab);
      }
      hasTabStatusChanged = true;
    }

    if (changeInfo.hasOwnProperty('status')) {
      if (changeInfo.status === 'complete') {
        const tempWhitelistOnReload = await getTabStatePropForTabId( tab.id, STATE_TEMP_WHITELIST_ON_RELOAD );
        const scrollPos             = await getTabStatePropForTabId( tab.id, STATE_SCROLL_POS) || null;
        const historyUrlToRemove    = await getTabStatePropForTabId( tab.id, STATE_HISTORY_URL_TO_REMOVE );
        const setAutodiscardable    = await getTabStatePropForTabId( tab.id, STATE_SET_AUTODISCARDABLE );
        await deleteTabStateForTabId(tab.id);

        if (historyUrlToRemove) {
          removeTabHistoryForUnsuspendedTab(historyUrlToRemove);
        }
        if (setAutodiscardable) {
          await gsChrome.tabsUpdate(tab.id, { autoDiscardable: true });
        }

        //init loaded tab
        await resetAutoSuspendTimerForTab(tab);
        if (gsUtils.isNormalTab(tab, true)) {
          let contentScriptStatus = await getContentScriptStatus(tab.id);
          if (!contentScriptStatus) {
            contentScriptStatus = await queueTabCheckUnlessCancelled(tab);
            if (contentScriptStatus === TAB_CHECK_CANCELLED) return;
          }
          gsUtils.log( tab.id, 'Content script status', contentScriptStatus );
        }
        initialiseTabContentScript(tab, tempWhitelistOnReload, scrollPos)
          .catch((error) => {
            gsUtils.warning( tab.id, 'tgs', 'handleUnsuspendedTabStateChanged', 'Failed to send init to content script. Tab may not behave as expected.', error );
          });
          // .then(() => {
          //   // could use returned tab status here below
          // });
      }

      hasTabStatusChanged = true;
    }

    //if tab is currently visible then update popup icon
    if (hasTabStatusChanged && await isCurrentFocusedTab(tab)) {
      calculateTabStatus(tab, null, (status) => {
        setIconStatus(status, tab.id);
      });
    }
  }

  function removeTabHistoryForUnsuspendedTab(suspendedUrl) {
    chrome.history.deleteUrl({ url: suspendedUrl });
    const originalUrl = gsUtils.getOriginalUrl(suspendedUrl);
    chrome.history.getVisits({ url: originalUrl }, (visits) => {
      //assume history entry will be the second to latest one (latest one is the currently visible page)
      //NOTE: this will break if the same url has been visited by another tab more recently than the
      //suspended tab (pre suspension)
      // const latestVisit = visits.pop();
      const previousVisit = visits.pop();
      if (previousVisit) {
        chrome.history.deleteRange(
          {
            startTime : (previousVisit.visitTime ?? 0) - 0.1,
            endTime   : (previousVisit.visitTime ?? 0) + 0.1,
          },
          () => {},
        );
      }
    });
  }

  function initialiseTabContentScript(tab, isTempWhitelist, scrollPos) {
    return new Promise(async (resolve, reject) => {
      const ignoreForms = await gsStorage.getOption(gsStorage.IGNORE_FORMS);
      gsMessages.sendInitTabToContentScript(tab.id, ignoreForms, isTempWhitelist, scrollPos, (error, response) => {
        if (error) {
          reject(error);
        }
        else {
          resolve(response);
        }
      });
    });
  }

  async function handleSuspendedTabStateChanged(tab, changeInfo) {
    if (
      !changeInfo.hasOwnProperty('status') &&
      !changeInfo.hasOwnProperty('discarded')
    ) {
      return;
    }

    gsUtils.log( tab.id, 'tgs', 'handleSuspendedTabStateChanged', changeInfo );

    // A tab discarded while its own initialiseSuspendedTab() job is queued or already
    // retrying stays isSuspendedTab() === true (the URL never changes on discard), so
    // background.js keeps routing its onUpdated events through this suspended branch
    // instead of the one that already cancels on a non-suspended transition. Without this,
    // a discard landing *after* that job's own one-time freshTab.discarded check (e.g.
    // during one of sendInitTabMessageWithRetry()'s own retry delays) had nothing left able
    // to stop it short of the full ~6s budget, occupying a limiter slot against a page with
    // no live receiver the whole time. Cancelling here reaches the same shared token that
    // retry loop already checks on every attempt, regardless of which one it's currently in.
    if (changeInfo.discarded) {
      _cancelInitSuspendedTab(tab.id);
    }

    // Manifest V3:  This function runs async, and the blank suspended pages load fast enough
    // where the state transitions from 'loading' to 'complete' before we have a chance to
    // write the tab state to session storage.  Instead of delaying or queuing the 'complete'
    // processing, it seems there's no reason to first detect 'loading' before initializing
    // the suspended tab upon 'complete'.  If tab state changes and changeInfo shows 'complete'
    // it seems we will ALWAYS want to initialize the suspended tab

    // For now, we'll keep the tab state save to session storage
    if (changeInfo.status && changeInfo.status === 'loading') {
      // gsUtils.log( tab.id, 'tgs', 'handleSuspendedTabStateChanged loading' );
      await setTabStatePropForTabId( tab.id, tgs.STATE_INITIALISE_SUSPENDED_TAB, true );
      return;
    }

    // NOTE: It's unclear why changeInfo.discarded is needed here.
    // If the tab has transitioned to discarded, we don't want to initialize it?
    if ( (changeInfo.status && changeInfo.status === 'complete') /* || changeInfo.discarded */ ) {
      // gsUtils.log( tab.id, 'tgs', 'handleSuspendedTabStateChanged complete or discarded' );
      gsTabSuspendManager.unqueueTabForSuspension(tab); //safety precaution
      // NOTE: See above as to why this is commented out
      // const shouldInitTab = await getTabStatePropForTabId( tab.id, STATE_INITIALISE_SUSPENDED_TAB );
      // if (shouldInitTab) {
      await initialiseSuspendedTab(tab);
      // }
    }
  }

  // chrome.tabs.onUpdated fires this listener independently per tab, with no throttling
  // of its own — when Chrome un-discards/reloads several suspended tabs at once (e.g. a
  // window regaining focus after being idle long enough for memory pressure to discard
  // them), every one of those tabs fires 'complete' within the same short window, and
  // each one immediately triggers real, memory-heavy work: suspended.js's own 'initTab'
  // handler awaits its full favicon/title/theme setup (IndexedDB reads included) before
  // ever calling sendResponse(), so chrome.tabs.sendMessage() here genuinely blocks on
  // that real work finishing, not just a quick acknowledgement — confirmed by reading
  // suspended.js's handleMessageRequest() directly, not inferred from timing alone,
  // after an earlier version of this fix wrongly assumed sends resolved almost
  // instantly and used a fixed-interval batch release instead of a real concurrency
  // bound, which review caught as still allowing unbounded concurrent in-flight work
  // whenever any single tab's response took longer than the batch interval.
  //
  // This holds a job's slot for its *actual* duration — released only once the real
  // work (message round trip + checkQueue enqueue) resolves, not on a fixed timer — so
  // a burst of many tabs is capped at this many genuinely concurrent in-flight jobs at
  // once, self-throttling harder the heavier the real work turns out to be.
  const INIT_SUSPENDED_TAB_CONCURRENCY = 5;
  let   _initSuspendedTabActive = 0;
  const _initSuspendedTabQueue = []; // { tabId, run, resolve }
  // Six successive review rounds each found a *new* place a queued-or-running job could go
  // stale (re-entry, unsuspending, navigating to a "special" URL, the awaits inside
  // initialiseSuspendedTab() before enqueueing, the awaits inside its closure before
  // sending, and finally the recursive retry delays inside sendInitTabMessageWithRetry()
  // itself) — because every fix so far re-checked freshness at one specific checkpoint,
  // and the job kept running past it into its next await regardless. A checkpoint-based
  // check can never close this off completely: there's always one more await downstream.
  //
  // A cancellation token closes the whole class at once instead: every place that already
  // detects "this tab is no longer suspended" (re-entry, background.js's dispatch,
  // removeTabIdReferences()) flips one shared, mutable token for that tab's current job —
  // queued *or* already running — and every checkpoint along the job's entire lifetime,
  // including inside the retry loop, consults the same token rather than re-deriving
  // freshness locally. One cancellation source of truth per job, checked everywhere that
  // job does anything, instead of a growing pile of point checks that can only ever cover
  // the specific await gaps someone happened to find.
  const _initSuspendedTabTokenByTabId = new Map(); // tabId -> { cancelled: boolean }
  function _runInitSuspendedTabLimited(tabId, fn) {
    // A queued-but-not-yet-started (or still-running) entry for the same tabId means this
    // tab is being re-initialised before its previous entry finished — e.g. an in-place
    // navigation (unsuspend command, address-bar entry) that doesn't fire onRemoved/
    // onReplaced, so removeTabIdReferences() never gets a chance to cancel it. Drop it in
    // favour of this fresh call, which reflects the tab's current state.
    _cancelInitSuspendedTab(tabId);
    const token = { cancelled: false };
    _initSuspendedTabTokenByTabId.set(tabId, token);
    return new Promise((resolve, reject) => {
      const run = () => {
        _initSuspendedTabActive++;
        const release = () => {
          _initSuspendedTabActive--;
          // Only this job's own token, not a newer one a fresh call above already
          // replaced it with for the same tabId.
          if (_initSuspendedTabTokenByTabId.get(tabId) === token) {
            _initSuspendedTabTokenByTabId.delete(tabId);
          }
          const next = _initSuspendedTabQueue.shift();
          if (next) next.run();
        };
        if (token.cancelled) {
          release();
          resolve();
          return;
        }
        fn(token).then(resolve, reject).finally(release);
      };
      if (_initSuspendedTabActive < INIT_SUSPENDED_TAB_CONCURRENCY) run();
      else _initSuspendedTabQueue.push({ tabId, run, resolve });
    });
  }
  // Called on re-entry above, from removeTabIdReferences() (itself invoked from
  // chrome.tabs.onRemoved), and directly from background.js's chrome.tabs.onUpdated
  // dispatch whenever gsUtils.isSuspendedTab(tab) reads false — covering removal,
  // unsuspending, navigating away, and navigating to a "special" URL isNormalTab()
  // excludes alike. Cancels a queued entry outright (nothing to await, so its promise
  // just resolves), and flips the shared token for an already-running one so every
  // checkpoint it passes through from here on — including sendInitTabMessageWithRetry()'s
  // own retry loop — sees the cancellation regardless of which specific await it's
  // currently sitting in.
  function _cancelInitSuspendedTab(tabId) {
    let hadQueuedEntry = false;
    for (let i = _initSuspendedTabQueue.length - 1; i >= 0; i--) {
      if (_initSuspendedTabQueue[i].tabId === tabId) {
        const [entry] = _initSuspendedTabQueue.splice(i, 1);
        entry.resolve(); // never started — nothing to await, resolve so the caller doesn't hang
        hadQueuedEntry = true;
      }
    }
    const token = _initSuspendedTabTokenByTabId.get(tabId);
    if (token) {
      token.cancelled = true;
      // A still-queued (never run()) job's token is never reached by release() inside
      // _runInitSuspendedTabLimited() — that only runs for a job that actually started —
      // so it would otherwise sit in this map for the rest of the service worker's
      // lifetime, one entry per cancelled-while-queued tab across repeated restore/
      // navigation bursts. _runInitSuspendedTabLimited() always calls this function
      // before creating a new token for the same tabId, so a queued entry and an active
      // job's token are never both current for the same tabId at once — finding a queued
      // entry here means this token belongs to that not-yet-started job specifically,
      // safe to delete immediately. An active job's token must stay, though: its own
      // release() still needs to find it there to confirm it's deleting its own, not a
      // newer one.
      if (hadQueuedEntry) _initSuspendedTabTokenByTabId.delete(tabId);
    }
  }

  async function initialiseSuspendedTab(tab) {
    gsUtils.log( tab.id, 'tgs', 'initialiseSuspendedTab' );
    // Captured now: a startup check pending when the page loaded covers it, even if that
    // check settles (and drops its reservation) before this initTab finishes (#523).
    const coveredByPendingCheck = gsTabCheckManager.hasPendingTabCheck(tab);
    const tabState = await getTabStateForTabId(tab.id);
    const unloadedUrl = tabState?.[STATE_UNLOADED_URL];
    const disableUnsuspendOnReload = tabState?.[STATE_DISABLE_UNSUSPEND_ON_RELOAD];
    await deleteTabStateForTabId(tab.id);

    if (await isCurrentFocusedTab(tab)) {
      setIconStatus(gsUtils.STATUS_SUSPENDED, tab.id);
    }

    //if a suspended tab is marked for unsuspendOnReload then unsuspend tab and return early
    const suspendedTabRefreshed = unloadedUrl === tab.url;
    if (suspendedTabRefreshed && !disableUnsuspendOnReload) {
      // Deliberately not throttled: this is an explicit user action (reload to unsuspend),
      // which should feel instant regardless of how many other tabs are mid-burst.
      await unsuspendTab(tab);
      return;
    }

    await _runInitSuspendedTabLimited(tab.id, async (token) => {
      // const tabView = getInternalViewByTabId(tab.id);
      const [discardAfterSuspend, sessionId] = await Promise.all([
        gsStorage.getOption(gsStorage.DISCARD_AFTER_SUSPEND),
        gsSession.getSessionId(),
      ]);
      // token.cancelled is flipped by _cancelInitSuspendedTab() the instant this tab is
      // detected as no longer suspended, from wherever that happens to be caught — no
      // longer just at this one checkpoint, since sendInitTabMessageWithRetry() below
      // keeps checking the same token through its own retry loop.
      if (token.cancelled) return;
      // Using a freshly-fetched tab here, not the one this closure captured, also avoids
      // sending a newly-navigated suspended page the previous URL's stale title/favicon.
      const freshTab = await chrome.tabs.get(tab.id).catch(() => null);
      // A tab Chrome discards while still on its suspended URL stays isSuspendedTab() ===
      // true (the URL never changes), so background.js keeps routing its onUpdated events
      // through the suspended branch — cancelInitSuspendedTab() (only called from the
      // non-suspended branch, re-entry, and removeTabIdReferences()) never sees it. Left
      // unchecked here, this would still send 'initTab' to a page with no live receiver
      // for the full retry budget. Bailing out here is enough on its own: discarding a
      // suspended tab doesn't unload its placeholder content permanently — the tab gets
      // its own fresh 'loading'/'complete' cycle (and therefore its own fresh call to this
      // function) whenever it's next reloaded, so nothing needs to be rescheduled from here.
      if (!freshTab || !gsUtils.isSuspendedTab(freshTab) || freshTab.url !== tab.url || freshTab.discarded) return;
      const quickInit = discardAfterSuspend && !freshTab.active;
      const payload = { action: 'initTab', tab: freshTab, quickInit, sessionId };
      let sendFailed = false;
      await sendInitTabMessageWithRetry(freshTab.id, payload, token)
        .catch((error) => {
          sendFailed = true;
          gsUtils.warning(freshTab.id, 'tgs', 'initialiseSuspendedTab', error);
        });
      // token.cancelled means sendInitTabMessageWithRetry() above stopped early (e.g. the
      // tab got discarded mid-retry) rather than actually delivering 'initTab' —
      // queueTabCheck() below is a *responsiveness* check for a page that was expected to
      // already be running by now, and reaching it anyway for a discarded tab resolves it
      // as unresponsive after its own delay and reloads (wakes) it, undoing the discard
      // this job just deferred to. sendFailed covers the other terminal case: a message
      // timeout (now treated as terminal, not retried, above) is caught here and only
      // logged, not surfaced any other way — the real send may still genuinely be
      // in-flight in the receiving page (its own execution isn't cancelled just because
      // this side gave up waiting). Reaching queueTabCheck() regardless would have
      // checkSuspendedTab() see an incomplete tab a few seconds later and dispatch a
      // second, fully duplicate 'initTab', exactly the concurrent-work multiplication
      // treating the timeout as terminal was meant to prevent in the first place.
      if (token.cancelled || sendFailed) return;
      // A check already queued or running, or one a startup pass will still run (e.g. a
      // restored page loading before its worker reaches it), verifies the page itself.
      // Queueing here would add a job outside that startup budget (#523).
      if (coveredByPendingCheck || gsTabCheckManager.hasPendingTabCheck(freshTab)) return;
      gsTabCheckManager.queueTabCheck(freshTab, { refetchTab: true }, 3000);
    });
  }

  // This message reaches suspended.html's own page script (not a content script), sent
  // right after the tab's status turns 'complete' — but that page's module script (and
  // therefore its chrome.runtime.onMessage listener) can still be a beat behind that
  // status flip, especially with many suspended tabs loading in the same burst (e.g.
  // browser startup or crash recovery with hundreds of tabs). A single failed send here
  // previously left the page's initTab() never called at all — no title, no favicon,
  // page never shown — until gsTabCheckManager's own recovery pass got to it, which
  // could take well over 10s under load or get lost entirely if a queued check's
  // setTimeout didn't survive a service worker recycle in between.
  //
  // The happy path (the overwhelming majority of tabs) resolves on the very first
  // attempt with zero added delay — retries only fire once a send has actually failed,
  // and every retry is a background message the user never perceives, not something
  // that blocks the page (already visible, just waiting to populate) or other tabs.
  // Under real stress-testing (hundreds of tabs, crash recovery) the previous fixed
  // 3×150ms=450ms budget still wasn't enough for some tabs; exponential backoff spends
  // more of that extra budget on the *later*, rarer retries instead of racing them all
  // at the same short interval, without slowing down anything that only needed 1-2 tries.
  const INIT_TAB_RETRY_DELAYS_MS = [100, 200, 400, 800, 1500, 3000]; // ~6s total budget

  // suspended.js's own message listener is responsible for always calling sendResponse()
  // eventually, including on failure (see messageRequestListener() there) — but that only
  // covers a JS exception; it can't help if the receiving page's own thread is genuinely
  // hung/frozen and never gets to run that code at all. chrome.tabs.sendMessage() has no
  // timeout of its own in that case: the returned promise simply never settles. Left
  // unbounded, that single stuck attempt would hold one of tgs.js's five
  // initSuspendedTab concurrency slots forever — enough hung tabs and every future
  // suspended tab stays queued indefinitely. Generous enough not to false-positive on a
  // legitimately slow (but working) initTab() — favicon build, IndexedDB reads — well
  // above what even a loaded page needs.
  const INIT_TAB_MESSAGE_TIMEOUT_MS = 10000;

  // gsUtils.withTimeout() can only ever settle its own wrapper promise early — it has no
  // way to actually cancel the underlying chrome.tabs.sendMessage() call or, more to the
  // point, whatever real work the receiving page's initTab() is already doing by the time
  // the timeout fires. Tagging the timeout's own Error lets the retry logic below tell
  // "this specific attempt's wrapper gave up waiting" apart from "the send itself failed
  // quickly" (no receiver yet, page still loading its own script) — the two need very
  // different handling just below.
  function sendInitTabMessageOnce(tabId, payload) {
    const ms = INIT_TAB_MESSAGE_TIMEOUT_MS;
    return gsUtils.withTimeout(chrome.tabs.sendMessage(tabId, payload), ms, () => {
      const error = new Error(`Timed out after ${ms}ms`);
      error.isInitTabTimeout = true;
      throw error;
    });
  }

  // token (optional, see _runInitSuspendedTabLimited() above) is re-checked before every
  // attempt, including the very first: a tab navigating away during one of this function's
  // own retry delays previously had nothing able to stop the recursion short of the full
  // ~6s budget, since cancellation only ever reached the queue or the job's setup, never
  // this loop itself.
  function sendInitTabMessageWithRetry(tabId, payload, token, attempt = 0) {
    if (token?.cancelled) return Promise.resolve();
    return sendInitTabMessageOnce(tabId, payload).catch((error) => {
      // A timeout here doesn't mean the send failed — it means this wrapper gave up
      // waiting on it. The real chrome.tabs.sendMessage() call, and whatever real work
      // (favicon decode, canvas, preview setup) the receiving page's initTab() started
      // doing in response, are both still running regardless, uncancelled. Retrying here
      // would fire a second 'initTab' at the same page, which starts a second, fully
      // duplicate run of that same real work racing the first — multiplied across every
      // concurrency slot doing the same thing, that's the exact kind of burst this
      // whole limiter exists to prevent. Terminal instead of retried, unlike a normal
      // quick send failure, which legitimately benefits from a short retry.
      if (error?.isInitTabTimeout || attempt >= INIT_TAB_RETRY_DELAYS_MS.length || token?.cancelled) throw error;
      const delayMs = INIT_TAB_RETRY_DELAYS_MS[attempt];
      return new Promise((resolve) => setTimeout(resolve, delayMs))
        .then(() => sendInitTabMessageWithRetry(tabId, payload, token, attempt + 1));
    });
  }

  async function removeTabIdReferences(tabId) {
    gsUtils.log(tabId, 'removing tabId references to', tabId);

    _cancelInitSuspendedTab(tabId);

    const focusedTabByWindow = await getCurrentFocusedTabIdByWindowId();
    for (const windowId of Object.keys(focusedTabByWindow)) {
      if (focusedTabByWindow[windowId] === tabId) {
        focusedTabByWindow[windowId] = null;
      }
    }
    await gsStorage.saveStorage('session', 'gsCurrentFocusedTabIdByWindowId', focusedTabByWindow);

    const statTabByWindow = await getCurrentStationaryTabIdByWindowId();
    for (const windowId of Object.keys(statTabByWindow)) {
      if (statTabByWindow[windowId] === tabId) {
        statTabByWindow[windowId] = null;
      }
    }
    await gsStorage.saveStorage('session', 'gsCurrentStationaryTabIdByWindowId', statTabByWindow);

    await deleteTabStateForTabId(tabId);
  }

  async function getSuspensionToggleHotkey() {
    let toggle = await gsStorage.getStorageJSON('session', 'gsSuspensionToggleHotkey');
    if (toggle === null) {
      toggle = await buildSuspensionToggleHotkey();
      await gsStorage.saveStorage('session', 'gsSuspensionToggleHotkey', toggle);
    }
    return toggle;
  }

  async function handleWindowFocusChanged(windowId) {
    gsUtils.log(windowId, 'tgs', 'handleWindowFocusChanged');
    if (windowId < 0 || windowId === await gsStorage.getStorageJSON('session', 'gsCurrentFocusedWindowId')) {
      return;
    }
    await setCurrentFocusedWindowId(windowId);

    // Get the active tab in the newly focused window
    chrome.tabs.query({ active: true }, (tabs) => {
      if (!tabs || !tabs.length) {
        return;
      }
      var focusedTab;
      for (var tab of tabs) {
        if (tab.windowId === windowId) {
          focusedTab = tab;
        }
      }
      if (!focusedTab) {
        gsUtils.warning( 'tgs', 'handleWindowFocusChanged', `Could not find active tab with windowId: ${windowId}. Window may have been closed.` );
        return;
      }

      //update icon
      calculateTabStatus(focusedTab, null, (status) => {
        setIconStatus(status, focusedTab.id);
      });

      //pause for a bit before assuming we're on a new window as some users
      //will key through intermediate windows to get to the one they want.
      queueNewWindowFocusTimer(focusedTab.id, windowId, focusedTab);
    });
  }

  async function handleTabFocusChanged(tabId, windowId) {
    gsUtils.log(tabId, 'tgs', 'handleTabFocusChanged');

    const focusedTab = await gsChrome.tabsGet(tabId);
    if (!focusedTab) {
      // If focusedTab is null then assume tab has been discarded between the
      // time the chrome.tabs.onActivated event was activated and now.
      // If so, then a subsequent chrome.tabs.onActivated event will be called
      // with the new discarded id
      gsUtils.log( tabId, 'tgs', 'Could not find newly focused tab. Assuming it has been discarded' );
      return;
    }

    const tabByWindow = await getCurrentFocusedTabIdByWindowId();
    const previouslyFocusedTabId = tabByWindow[windowId];
    tabByWindow[windowId] = tabId;
    await gsStorage.saveStorage('session', 'gsCurrentFocusedTabIdByWindowId', tabByWindow);

    // If the tab focused before this was the keyboard shortcuts page, then update hotkeys on suspended pages
    if (await gsStorage.getStorageJSON('session', 'gsTriggerHotkeyUpdate')) {
      const oldHotkey = await gsStorage.getStorageJSON('session', 'gsSuspensionToggleHotkey');
      const newHotkey = await buildSuspensionToggleHotkey();
      if (oldHotkey !== newHotkey) {
        await gsStorage.saveStorage('session', 'gsSuspensionToggleHotkey', newHotkey);
        const contexts = await gsChrome.contextsGetByViewName('suspended');
        for (const context of contexts) {
          if (context.tabId) {
            await chrome.tabs.sendMessage(context.tabId, { action: 'updateCommand', tabId: context.tabId })
              .catch((error) => {
                gsUtils.warning(context.tabId, 'tgs', 'handleTabFocusChanged', 'Failed to send updateCommand to content script', error);
              });
          }
        }
      }
      await gsStorage.saveStorage('session', 'gsTriggerHotkeyUpdate', false);
    }

    gsTabDiscardManager.unqueueTabForDiscard(focusedTab);

    // If normal tab, then ensure it has a responsive content script
    let contentScriptStatus = null;
    if (gsUtils.isNormalTab(focusedTab, true)) {
      contentScriptStatus = await getContentScriptStatus(focusedTab.id);
      if (!contentScriptStatus) {
        contentScriptStatus = await queueTabCheckUnlessCancelled(focusedTab);
        if (contentScriptStatus === TAB_CHECK_CANCELLED) return;
      }
      gsUtils.log( focusedTab.id, 'tgs', 'getContentScriptStatus', contentScriptStatus );
    }

    //update icon
    const status = await new Promise(async (resolve) => {
      await calculateTabStatus(focusedTab, contentScriptStatus, resolve);
    });

    //if this tab still has focus then update icon
    if ((await getCurrentFocusedTabIdByWindowId())[windowId] === focusedTab.id) {
      setIconStatus(status, focusedTab.id);
    }

    //pause for a bit before assuming we're on a new tab as some users
    //will key through intermediate tabs to get to the one they want.
    queueNewTabFocusTimer(tabId, windowId, focusedTab);

    if (gsUtils.isBrowserInternalURL(focusedTab.url, '://extensions/shortcuts')) {
      await gsStorage.saveStorage('session', 'gsTriggerHotkeyUpdate', true);
    }

    const discardAfterSuspend = await gsStorage.getOption(gsStorage.DISCARD_AFTER_SUSPEND);
    if (!discardAfterSuspend) {
      return;
    }

    //queue job to discard previously focused tab
    const previouslyFocusedTab = previouslyFocusedTabId
      ? await gsChrome.tabsGet(previouslyFocusedTabId)
      : null;
    if (!previouslyFocusedTab) {
      gsUtils.log( previouslyFocusedTabId, 'tgs', 'Could not find tab. Has probably already been discarded' );
      return;
    }
    if (!gsUtils.isSuspendedTab(previouslyFocusedTab)) {
      return;
    }

    //queue tabCheck for previouslyFocusedTab. that will force a discard afterwards
    //but also avoids conflicts if this tab is already scheduled for checking
    gsUtils.log( previouslyFocusedTabId, 'tgs', 'Queueing previously focused tab for discard via tabCheckManager' );
    gsTabCheckManager.queueTabCheck(previouslyFocusedTab, {}, 1000);
  }

  function queueNewWindowFocusTimer(tabId, windowId, focusedTab) {
    clearTimeout(_newWindowFocusTimer);
    _newWindowFocusTimer = setTimeout(async () => {
      const previousStationaryWindowId = await gsStorage.getStorageJSON('session', 'gsCurrentStationaryWindowId');
      await setCurrentStationaryWindowId(windowId);
      var previousStationaryTabId = (await getCurrentStationaryTabIdByWindowId())[previousStationaryWindowId];
      await handleNewStationaryTabFocus(tabId, previousStationaryTabId, focusedTab);
    }, focusDelay);
  }

  function queueNewTabFocusTimer(tabId, windowId, focusedTab) {
    clearTimeout(_newTabFocusTimer);
    _newTabFocusTimer = setTimeout(async () => {
      const statTabByWindow = await getCurrentStationaryTabIdByWindowId();
      const previousStationaryTabId = statTabByWindow[windowId];
      statTabByWindow[windowId] = focusedTab.id;
      await gsStorage.saveStorage('session', 'gsCurrentStationaryTabIdByWindowId', statTabByWindow);
      await handleNewStationaryTabFocus(tabId, previousStationaryTabId, focusedTab);
    }, focusDelay);   // @WARN: This line is reporting a comms error, from sendMessage below
  }

  async function handleNewStationaryTabFocus( focusedTabId, previousStationaryTabId, focusedTab, ) {
    gsUtils.log(focusedTabId, 'tgs', 'handleNewStationaryTabFocus');

    if (gsUtils.isSuspendedTab(focusedTab)) {
      await handleSuspendedTabFocusGained(focusedTab);
    }
    else if (gsUtils.isNormalTab(focusedTab)) {
      const queuedTabDetails = gsTabSuspendManager.getQueuedTabDetails( focusedTab, );
      //if focusedTab is already in the queue for suspension then remove it.
      if (queuedTabDetails) {
        //although sometimes it seems that this is a 'fake' tab focus resulting
        //from the popup menu disappearing. in these cases the previousStationaryTabId
        //should match the current tabId (fix for issue #735)
        const isRealTabFocus =
          previousStationaryTabId && previousStationaryTabId !== focusedTabId;

        //also, only cancel suspension if the tab suspension request has a forceLevel > 1
        const isLowForceLevel = queuedTabDetails.executionProps.forceLevel > 1;

        if (isRealTabFocus && isLowForceLevel) {
          gsTabSuspendManager.unqueueTabForSuspension(focusedTab);
        }
      }
    }
    else if (focusedTab.url === chrome.runtime.getURL('options.html')) {
      if (await gsChrome.contextGetByTabId(focusedTab.id)) {
        await chrome.tabs.sendMessage(focusedTab.id, { action: 'initSettings', tab: focusedTab })
          .catch((error) => {
            gsUtils.warning(focusedTab.id, 'tgs', 'handleNewStationaryTabFocus', 'Failed to send initSettings to content script', error);
          });
      }
    }

    //Reset timer on tab that lost focus.
    //NOTE: This may be due to a change in window focus in which case the tab may still have .active = true
    if (previousStationaryTabId && previousStationaryTabId !== focusedTabId) {
      chrome.tabs.get(previousStationaryTabId, async (previousStationaryTab) => {
        if (chrome.runtime.lastError) {
          //Tab has probably been removed
          return;
        }
        if (
          previousStationaryTab &&
          gsUtils.isNormalTab(previousStationaryTab) &&
          !(await gsUtils.isProtectedActiveTab(previousStationaryTab))
        ) {
          await resetAutoSuspendTimerForTab(previousStationaryTab);
        }
      });
    }
  }

  async function handleSuspendedTabFocusGained(focusedTab) {
    if (focusedTab.status !== 'loading') {
      //safety check to ensure suspended tab has been initialised
      gsTabCheckManager.queueTabCheck(focusedTab, { refetchTab: false }, 0);
    }

    // check for auto-unsuspend
    var autoUnsuspend = await gsStorage.getOption(gsStorage.UNSUSPEND_ON_FOCUS);
    if (autoUnsuspend) {
      if (navigator.onLine) {
        await unsuspendTab(focusedTab);
      }
      else {
        if (await gsChrome.contextGetByTabId(focusedTab.id)) {
          await chrome.tabs.sendMessage(focusedTab.id, { action: 'showNoConnectivityMessage', tab: focusedTab })
            .catch((error) => {
              gsUtils.warning(focusedTab.id, 'tgs', 'handleSuspendedTabFocusGained', 'Failed to send showNoConnectivityMessage to content script', error);
            });
        }
      }
    }
  }

  function promptForFilePermissions() {
    getCurrentlyActiveTab((activeTab) => {
      chrome.tabs.create({
        url: chrome.runtime.getURL('permissions.html'),
        index: activeTab.index + 1,
      });
    });
  }

  async function getCurrentStationaryTabIdByWindowId() {
    return (await gsStorage.getStorageJSON('session', 'gsCurrentStationaryTabIdByWindowId')) || {};
  }

  async function getCurrentFocusedTabIdByWindowId() {
    return (await gsStorage.getStorageJSON('session', 'gsCurrentFocusedTabIdByWindowId')) || {};
  }

  async function setCurrentStationaryWindowId(value) {
    return gsStorage.saveStorage('session', 'gsCurrentStationaryWindowId', value);
  }

  async function setCurrentFocusedWindowId(value) {
    return gsStorage.saveStorage('session', 'gsCurrentFocusedWindowId', value);
  }

  async function isCharging() {
    return gsStorage.getStorageJSON('session', 'gsIsCharging');
  }

  async function setCharging(value) {
    return gsStorage.saveStorage('session', 'gsIsCharging', value);
  }


  function getContentScriptStatus(tabId, knownContentScriptStatus) {
    return new Promise((resolve) => {
      if (knownContentScriptStatus) {
        resolve(knownContentScriptStatus);
      }
      else {
        gsMessages.sendRequestInfoToContentScript(tabId, (error, tabInfo) => {
          gsUtils.log(tabId, 'sendRequestInfoToContentScript', error, tabInfo);
          if (error) {
            gsUtils.warning(tabId, 'tgs', 'getContentScriptStatus', 'Failed', error);
          }
          if (tabInfo) {
            resolve(tabInfo.status);
          }
          else {
            resolve(null);
          }
        });
      }
    });
  }

  // Suspending a tab cancels its queued check (executeTabSuspension()), and a tab suspended
  // right after it loads or gains focus is still being checked by the handler that saw that.
  // The cancellation is not an error there: the handler stops, since the rest of it would
  // work from the tab as it was before the suspension (#615).
  const TAB_CHECK_CANCELLED = Symbol('tab check cancelled');
  async function queueTabCheckUnlessCancelled(tab) {
    try {
      return await gsTabCheckManager.queueTabCheckAsPromise(tab, {}, 0);
    }
    catch (error) {
      gsUtils.log(tab.id, 'tgs', 'tab check did not finish', error);
      return TAB_CHECK_CANCELLED;
    }
  }

  //possible suspension states are:
  //loading: tab object has a state of 'loading'
  //normal: a tab that will be suspended
  //blockedFile: a file:// tab that can theoretically be suspended but is being blocked by the user's settings
  //special: a tab that cannot be suspended
  //suspended: a tab that is suspended
  //discarded: a tab that has been discarded
  //never: suspension timer set to 'never suspend'
  //formInput: a tab that has a partially completed form (and IGNORE_FORMS is true)
  //audible: a tab that is playing audio (and IGNORE_AUDIO is true)
  //active: a tab that is active (and IGNORE_ACTIVE_TABS is true)
  //tempWhitelist: a tab that has been manually paused
  //pinned: a pinned tab (and IGNORE_PINNED is true)
  //whitelisted: a tab that has been whitelisted
  //charging: computer currently charging (and IGNORE_WHEN_CHARGING is true)
  //noConnectivity: internet currently offline (and IGNORE_WHEN_OFFLINE is true)
  //unknown: an error detecting tab status
  async function calculateTabStatus(tab, knownContentScriptStatus, callback) {
    //check for loading
    if (tab.status === 'loading') {
      callback(gsUtils.STATUS_LOADING);
      return;
    }
    //check if it is a blockedFile tab (this needs to have precedence over isSpecialTab).
    //calculateTabStatus() runs directly in popup.js/debug.js's own module instance, not
    //only via background.js's (the only one that calls gsSession.initAsPromised()), so
    //make sure this context's own file-permission state has resolved at least once (#514).
    if (gsUtils.isFileTab(tab)) {
      await gsSession.ensureFileUrlsStateReady();
    }
    if (gsUtils.isBlockedFileTab(tab)) {
      callback(gsUtils.STATUS_BLOCKED_FILE);
      return;
    }
    //check if it is a special tab
    if (gsUtils.isSpecialTab(tab)) {
      callback(gsUtils.STATUS_SPECIAL);
      return;
    }
    //check if tab has been discarded
    if (gsUtils.isDiscardedTab(tab)) {
      callback(gsUtils.STATUS_DISCARDED);
      return;
    }
    //check if it has already been suspended
    if (gsUtils.isSuspendedTab(tab)) {
      callback(gsUtils.STATUS_SUSPENDED);
      return;
    }
    //check whitelist
    if (await gsUtils.checkWhiteList(tab.url)) {
      callback(gsUtils.STATUS_WHITELISTED);
      return;
    }
    //check never suspend
    //should come after whitelist check as it causes popup to show the whitelisting option
    let effectiveSuspendTime = await gsStorage.getOption(gsStorage.SUSPEND_TIME);
    if ((await isCharging()) === false) {
      const suspendTimeOnBattery = await gsStorage.getOption(gsStorage.SUSPEND_TIME_ON_BATTERY);
      if (suspendTimeOnBattery !== '') {
        effectiveSuspendTime = suspendTimeOnBattery;
      }
    }
    if (effectiveSuspendTime === '0') {
      callback(gsUtils.STATUS_NEVER);
      return;
    }

    getContentScriptStatus(tab.id, knownContentScriptStatus).then(
      async (contentScriptStatus) => {
        if ( contentScriptStatus && contentScriptStatus !== gsUtils.STATUS_NORMAL ) {
          callback(contentScriptStatus);
          return;
        }
        //check running on battery
        if ( await gsStorage.getOption(gsStorage.IGNORE_WHEN_CHARGING) && await isCharging() ) {
          callback(gsUtils.STATUS_CHARGING);
          return;
        }
        //check internet connectivity
        if ( await gsStorage.getOption(gsStorage.IGNORE_WHEN_OFFLINE) && !navigator.onLine ) {
          callback(gsUtils.STATUS_NOCONNECTIVITY);
          return;
        }
        //check pinned tab
        if (await gsUtils.isProtectedPinnedTab(tab)) {
          callback(gsUtils.STATUS_PINNED);
          return;
        }
        //check audible tab
        if (await gsUtils.isProtectedAudibleTab(tab)) {
          callback(gsUtils.STATUS_AUDIBLE);
          return;
        }
        //check app-mode window tab (#154)
        if (await gsUtils.isProtectedAppWindowTab(tab)) {
          callback(gsUtils.STATUS_APP_WINDOW);
          return;
        }
        //check tab in a tab group (#133)
        if (await gsUtils.isProtectedGroupedTab(tab)) {
          callback(gsUtils.STATUS_GROUPED_TAB);
          return;
        }
        //check never-suspend tab group (#133)
        if (await gsUtils.isProtectedTabGroupTab(tab)) {
          callback(gsUtils.STATUS_TAB_GROUP);
          return;
        }
        //check active
        if (await gsUtils.isProtectedActiveTab(tab)) {
          callback(gsUtils.STATUS_ACTIVE);
          return;
        }
        if (contentScriptStatus) {
          callback(contentScriptStatus); // should be 'normal'
          return;
        }
        callback(gsUtils.STATUS_UNKNOWN);
      },
    );
  }

  function getActiveTabStatus(callback) {
    getCurrentlyActiveTab((tab) => {
      if (!tab) {
        callback(gsUtils.STATUS_UNKNOWN);
        return;
      }
      calculateTabStatus(tab, null, (status) => {
        callback(status);
      });
    });
  }

  //change the icon to either active or inactive
  async function setIconStatus(status, tabId) {
    // gsUtils.log(tabId, 'Setting icon status', status);
    // 'loading' says nothing about whether the tab can be suspended, so leave the icon
    // alone: Chrome already reset it to the default (active) one when the navigation
    // committed, and the 'complete' handler paints the real status once loading ends.
    // Painting the paused badge here showed "paused" for the whole page load (#450).
    if (status === gsUtils.STATUS_LOADING) {
      return;
    }
    var basePath = ![gsUtils.STATUS_NORMAL, gsUtils.STATUS_ACTIVE].includes(status)
      ? ICON_SUSPENSION_PAUSED
      : ICON_SUSPENSION_ACTIVE;
    var path = {};
    for (const [size, p] of Object.entries(basePath)) {
      path[size] = await gsMascot.resolvePath(p);
    }
    // gsUtils.log(tabId, 'Setting icon status', path);
    chrome.action.setIcon({ path, tabId }, () => {
      if (chrome.runtime.lastError) {
        gsUtils.warning(tabId, 'tgs', 'setIconStatus', chrome.runtime.lastError);
      }
    });
  }

  // Updates the extension-wide default icon (i.e. the icon shown for any tab that
  // doesn't have its own tab-specific icon set via setIconStatus above). This matters
  // for TMS's own pages (options, about, etc.): they're "special" tabs that never go
  // through setIconStatus, and Chrome resets a tab's icon override on navigation, so
  // without this the toolbar icon falls back to the manifest default (always the new
  // mascot) whenever you navigate between TMS pages while the legacy setting is on.
  async function refreshDefaultIcon() {
    const path = {};
    for (const [size, p] of Object.entries(ICON_SUSPENSION_ACTIVE)) {
      path[size] = await gsMascot.resolvePath(p);
    }
    chrome.action.setIcon({ path }, () => {
      if (chrome.runtime.lastError) {
        gsUtils.warning('tgs', 'refreshDefaultIcon', chrome.runtime.lastError);
      }
    });
  }

  function setIconStatusForActiveTab() {
    getCurrentlyActiveTab((tab) => {
      if (!tab) {
        return;
      }
      calculateTabStatus(tab, null, (status) => {
        setIconStatus(status, tab.id);
      });
    });
  }

  async function toggleSuspendStateOfTab(tab) {
    if (!tab) return;
    if (gsUtils.isSuspendedTab(tab)) {
      await unsuspendTab(tab);
    } else {
      gsTabSuspendManager.queueTabForSuspension(tab, 1);
    }
  }

  async function requestToggleTempWhitelistStateOfTab(tab) {
    if (!tab) return;
    if (gsUtils.isSuspendedTab(tab)) {
      await unsuspendTab(tab);
      return;
    }
    if (!gsUtils.isNormalTab(tab, true)) return;
    calculateTabStatus(tab, null, (status) => {
      if (status === gsUtils.STATUS_ACTIVE || status === gsUtils.STATUS_NORMAL) {
        setTempWhitelistStateForTab(tab, null);
      } else if (status === gsUtils.STATUS_TEMPWHITELIST || status === gsUtils.STATUS_FORMINPUT) {
        unsetTempWhitelistStateForTab(tab, null);
      }
    });
  }

  async function whitelistTab(tab, includePath) {
    if (!tab) return;
    if (gsUtils.isSuspendedTab(tab)) {
      const url = gsUtils.getRootUrl(gsUtils.getOriginalUrl(tab.url), includePath, false);
      await gsUtils.saveToWhitelist(url);
      await unsuspendTab(tab);
    } else if (gsUtils.isNormalTab(tab)) {
      const url = gsUtils.getRootUrl(tab.url, includePath, false);
      await gsUtils.saveToWhitelist(url);
      calculateTabStatus(tab, null, (status) => {
        setIconStatus(status, tab.id);
      });
    }
  }

  //HANDLERS FOR RIGHT-CLICK CONTEXT MENU
  // Serializes every buildContextMenu() call — from background.js's rebuildContextMenu()
  // (top-level wake + onInstalled) and from gsUtils.js's ADD_CONTEXT settings-change
  // handler alike — behind one shared chain, so a removeAll()+create() sequence from one
  // caller can never interleave with another caller's own removeAll()/create() calls
  // (mc-triage review on PR #500: two unsynchronized rebuildContextMenu() calls on every
  // install/update could otherwise race, one's removeAll() wiping the other's just-created
  // items, or their create() calls colliding on duplicate ids).
  let _contextMenuChain = Promise.resolve();
  function buildContextMenu(showContextMenu) {
    const result = _contextMenuChain.then(() => _buildContextMenuImpl(showContextMenu));
    // Keep the chain alive even if this call's removal/creation throws, so a later,
    // unrelated call still runs instead of being stuck behind a permanently rejected chain.
    _contextMenuChain = result.catch(() => {});
    return result;
  }

  // Single source of truth for the whole "clear then rebuild from the current setting"
  // sequence — used by background.js (top-level wake + onInstalled) AND gsUtils.js's
  // ADD_CONTEXT settings-change handler (mc-triage review round 3, PR #500: that handler
  // used to call buildContextMenu(addContextMenu) directly, a single call with no
  // preceding removeAll(), which could create() duplicate-id items if the menu already
  // existed). Coalesces concurrent calls to itself into the one already in flight instead
  // of starting a second, redundant removeAll->getOption->create sequence (the top-level
  // and onInstalled calls otherwise fire independently on every install/update).
  let _rebuildContextMenuPromise = null;
  let _rebuildContextMenuDirty = false;
  async function rebuildContextMenu() {
    if (chrome.extension.inIncognitoContext) return;
    if (_rebuildContextMenuPromise) {
      // A call arriving while a rebuild is already running would otherwise just get hand
      // back that in-flight promise as-is, which reads ADD_CONTEXT only once, near its
      // start -- if that's the very setting change this call exists to apply, the
      // in-flight run finishes using the value from before this call happened, and nothing
      // re-reads it until some later change or a session restart (Codex review, PR #500:
      // e.g. gsUtils.js's ADD_CONTEXT settings-change handler firing again while an earlier
      // rebuild from that same handler, onInstalled, or the wake-time self-heal is still in
      // flight). Marking dirty makes the in-flight run loop once more with a fresh read
      // before resolving, similar in spirit to gsTabQueue.js's own follow-up mechanism.
      _rebuildContextMenuDirty = true;
      return _rebuildContextMenuPromise;
    }
    _rebuildContextMenuPromise = (async () => {
      try {
        do {
          _rebuildContextMenuDirty = false;
          await buildContextMenu(false);
          const contextMenus = await gsStorage.getOption(gsStorage.ADD_CONTEXT);
          await buildContextMenu(contextMenus);
        } while (_rebuildContextMenuDirty);
      }
      finally {
        _rebuildContextMenuPromise = null;
      }
    })();
    return _rebuildContextMenuPromise;
  }

  // Issues the create() and resolves once the browser has dealt with it. A rejected
  // property throws here, synchronously, exactly as chrome.contextMenus.create() does.
  function createContextMenuItem(properties) {
    let resolveCreated;
    const created = new Promise((resolve) => {
      resolveCreated = resolve;
    });
    chrome.contextMenus.create(properties, () => {
      if (chrome.runtime.lastError) {
        gsUtils.warning('tgs', 'contextMenus.create', properties.id, chrome.runtime.lastError.message);
      }
      resolveCreated();
    });
    return created;
  }

  function _buildContextMenuImpl(showContextMenu) {
    /** @type { chrome.contextMenus.CreateProperties['contexts'] } */
    const allContexts = ['page', 'frame', 'editable', 'image', 'video', 'audio']; //'selection',

    if (!showContextMenu) {
      // Returned so callers (background.js's rebuildContextMenu()) can await the removal
      // before issuing the create() calls below — chrome.contextMenus.removeAll() is
      // async, and an unawaited one racing against the creates that follow it can delete
      // the just-created items instead of the stale ones it was meant to clear (Codex
      // review, PR #500). removeAll() only returns a Promise from Chrome 123+ (returns
      // undefined below that), but manifest.json's minimum_chrome_version is 110, so it's
      // wrapped in an explicit Promise via the callback form to actually await completion
      // across the whole supported range (Codex review round 2).
      return new Promise((resolve) => chrome.contextMenus.removeAll(resolve));
    }
    else {
      chrome.contextMenus.create({
        id: 'open_link_in_suspended_tab',
        title: gsUtils.getMessage('js_context_open_link_in_suspended_tab'),
        contexts: ['link'],
        // onclick: (info, tab) => { openLinkInSuspendedTab(tab, info.linkUrl); },
      });

      chrome.contextMenus.create({
        id: 'toggle_suspend_state',
        title: gsUtils.getMessage('js_context_toggle_suspend_state'),
        contexts: allContexts,
        // onclick: () => toggleSuspendedStateOfHighlightedTab(),
      });
      chrome.contextMenus.create({
        id: 'toggle_pause_suspension',
        title: gsUtils.getMessage('js_context_toggle_pause_suspension'),
        contexts: allContexts,
        // onclick: () => requestToggleTempWhitelistStateOfHighlightedTab(),
      });
      chrome.contextMenus.create({
        id: 'never_suspend_page',
        title: gsUtils.getMessage('js_context_never_suspend_page'),
        contexts: allContexts,
        // onclick: () => whitelistHighlightedTab(true),
      });
      chrome.contextMenus.create({
        id: 'never_suspend_domain',
        title: gsUtils.getMessage('js_context_never_suspend_domain'),
        contexts: allContexts,
        // onclick: () => whitelistHighlightedTab(false),
      });

      chrome.contextMenus.create({
        id: 'separator1',
        type: 'separator',
        contexts: allContexts,
      });
      chrome.contextMenus.create({
        id: 'suspend_selected_tabs',
        title: gsUtils.getMessage('js_context_suspend_selected_tabs'),
        contexts: allContexts,
        // onclick: () => suspendSelectedTabs(),
      });
      chrome.contextMenus.create({
        id: 'unsuspend_selected_tabs',
        title: gsUtils.getMessage('js_context_unsuspend_selected_tabs'),
        contexts: allContexts,
        // onclick: () => unsuspendSelectedTabs(),
      });
      chrome.contextMenus.create({
        id: 'suspend_tab_group',
        title: gsUtils.getMessage('js_context_suspend_tab_group'),
        contexts: allContexts,
      });
      chrome.contextMenus.create({
        id: 'unsuspend_tab_group',
        title: gsUtils.getMessage('js_context_unsuspend_tab_group'),
        contexts: allContexts,
      });
      chrome.contextMenus.create({
        id: 'suspend_ungrouped_tabs',
        title: gsUtils.getMessage('js_context_suspend_ungrouped_tabs'),
        contexts: allContexts,
      });
      chrome.contextMenus.create({
        id: 'unsuspend_ungrouped_tabs',
        title: gsUtils.getMessage('js_context_unsuspend_ungrouped_tabs'),
        contexts: allContexts,
      });

      // Gated on the active tab, which for a page menu is the tab it acts on. Created
      // disabled so a right-click before the first refresh under-offers rather than misleads.
      chrome.contextMenus.create({
        id: 'never_suspend_group',
        title: gsUtils.getMessage('js_context_never_suspend_group_unnamed'),
        enabled: false,
        contexts: allContexts,
      });
      chrome.contextMenus.create({
        id: 'allow_suspending_group',
        title: gsUtils.getMessage('js_context_allow_suspending_group'),
        enabled: false,
        contexts: allContexts,
      });

      chrome.contextMenus.create({
        id: 'separator2',
        type: 'separator',
        contexts: allContexts,
      });
      chrome.contextMenus.create({
        id: 'soft_suspend_other_tabs_in_window',
        title: gsUtils.getMessage('js_context_soft_suspend_other_tabs_in_window'),
        contexts: allContexts,
        // onclick: () => suspendAllTabs(false),
      });
      chrome.contextMenus.create({
        id: 'force_suspend_other_tabs_in_window',
        title: gsUtils.getMessage('js_context_force_suspend_other_tabs_in_window'),
        contexts: allContexts,
        // onclick: () => suspendAllTabs(true),
      });
      chrome.contextMenus.create({
        id: 'unsuspend_all_tabs_in_window',
        title: gsUtils.getMessage('js_context_unsuspend_all_tabs_in_window'),
        contexts: allContexts,
        // onclick: () => unsuspendAllTabs(),
      });

      chrome.contextMenus.create({
        id: 'separator3',
        type: 'separator',
        contexts: allContexts,
      });
      chrome.contextMenus.create({
        id: 'soft_suspend_all_tabs',
        title: gsUtils.getMessage('js_context_soft_suspend_all_tabs'),
        contexts: allContexts,
        // onclick: () => suspendAllTabsInAllWindows(false),
      });
      chrome.contextMenus.create({
        id: 'force_suspend_all_tabs',
        title: gsUtils.getMessage('js_context_force_suspend_all_tabs'),
        contexts: allContexts,
        // onclick: () => suspendAllTabsInAllWindows(true),
      });
      chrome.contextMenus.create({
        id: 'unsuspend_all_tabs',
        title: gsUtils.getMessage('js_context_unsuspend_all_tabs'),
        contexts: allContexts,
        // onclick: () => unsuspendAllTabsInAllWindows(),
      });

      chrome.contextMenus.create({
        id: 'separator4',
        type: 'separator',
        contexts: allContexts,
      });

      // Tab strip context menu items (right-click on tab in tab bar)
      const tabStripItems = [
        {
          id: 'tab_toggle_suspend',
          title: gsUtils.getMessage('js_context_toggle_suspend_state'),
          contexts: ['tab'],
        },
        {
          id: 'tab_toggle_pause',
          title: gsUtils.getMessage('js_context_toggle_pause_suspension'),
          contexts: ['tab'],
        },
        {
          id: 'tab_never_suspend_domain',
          title: gsUtils.getMessage('js_context_never_suspend_domain'),
          contexts: ['tab'],
        },
        {
          id: 'tab_never_suspend_page',
          title: gsUtils.getMessage('js_context_never_suspend_page'),
          contexts: ['tab'],
        },
        {
          id: 'tab_suspend_group',
          title: gsUtils.getMessage('js_context_suspend_tab_group'),
          contexts: ['tab'],
        },
        {
          id: 'tab_unsuspend_group',
          title: gsUtils.getMessage('js_context_unsuspend_tab_group'),
          contexts: ['tab'],
        },
        // enabled always: they act on the right-clicked tab, so gating on the active one would
        // grey them out on valid targets. See refreshNeverSuspendGroupMenuItems().
        {
          id: 'tab_never_suspend_group',
          title: gsUtils.getMessage('js_context_never_suspend_group'),
          contexts: ['tab'],
        },
        {
          id: 'tab_allow_suspending_group',
          title: gsUtils.getMessage('js_context_allow_suspending_group'),
          contexts: ['tab'],
        },
        {
          id: 'tab_suspend_ungrouped',
          title: gsUtils.getMessage('js_context_suspend_ungrouped_tabs'),
          contexts: ['tab'],
        },
        {
          id: 'tab_unsuspend_ungrouped',
          title: gsUtils.getMessage('js_context_unsuspend_ungrouped_tabs'),
          contexts: ['tab'],
        },
        {
          id: 'tab_separator1',
          type: 'separator',
          contexts: ['tab'],
        },
        {
          id: 'tab_soft_suspend_other_tabs',
          title: gsUtils.getMessage('js_context_soft_suspend_other_tabs_in_window'),
          contexts: ['tab'],
        },
        {
          id: 'tab_unsuspend_all_in_window',
          title: gsUtils.getMessage('js_context_unsuspend_all_tabs_in_window'),
          contexts: ['tab'],
        },
        {
          id: 'tab_separator2',
          type: 'separator',
          contexts: ['tab'],
        },
        {
          id: 'tab_soft_suspend_all',
          title: gsUtils.getMessage('js_context_soft_suspend_all_tabs'),
          contexts: ['tab'],
        },
        {
          id: 'tab_unsuspend_all',
          title: gsUtils.getMessage('js_context_unsuspend_all_tabs'),
          contexts: ['tab'],
        },
      ];

      // Every create() from here on reports back, and the build resolves with the last
      // one issued (mc-triage review round 3, PR #500): chrome.contextMenus.create() calls
      // are processed by the browser in the order issued, so that one settling means every
      // create() before it is done too. Without this, buildContextMenu(true) used to
      // resolve as soon as JS finished issuing the create() calls, not once Chrome
      // actually finished creating them — the next queued call on _contextMenuChain (e.g.
      // a settings-toggle's own removeAll()) could then start while these were still
      // landing in the browser process.
      let lastCreate = createContextMenuItem({
        id: 'open_session_history',
        title: gsUtils.getMessage('html_recovery_go_to_session_manager'),
        contexts: allContexts,
      });

      // The 'tab' context is recent: Chrome 147 and older throw on it in create(), and
      // manifest.json's minimum_chrome_version is 110. The tab strip menu is an extra, so
      // a browser that refuses it keeps the page menu built above and goes without.
      // Only the first item is tried that way: it tells whether the browser takes the
      // context at all. A throw on a later one is a defect in that item and is not caught.
      const [firstTabStripItem, ...otherTabStripItems] = tabStripItems;
      let tabStripMenuAvailable = true;
      try {
        lastCreate = createContextMenuItem(firstTabStripItem);
      }
      catch (error) {
        tabStripMenuAvailable = false;
        const reason = String(error?.message ?? error);
        if (reason.includes("property 'contexts'")) {
          // the refusal this is here for, in Chrome's own words
          gsUtils.log('tgs', 'Tab strip context menu not available on this browser:', reason);
        }
        else {
          // anything else is a defect in this item, not an old browser: say so at a level
          // that gets read, and still leave the page menu standing
          gsUtils.warning('tgs', 'Could not create the tab strip context menu:', reason);
        }
      }
      if (tabStripMenuAvailable) {
        for (const item of otherTabStripItems) {
          lastCreate = createContextMenuItem(item);
        }
      }

      // enable the page item above if the tab in front of the user is in a named group (#133)
      // Debounced/fire-and-forget (own internal setTimeout), so it doesn't need to be
      // awaited here and its ordering relative to lastCreate above doesn't matter.
      refreshNeverSuspendGroupMenuItems();

      return lastCreate;
    }
  }







  return {
    STATE_UNLOADED_URL,
    STATE_INITIALISE_SUSPENDED_TAB,
    STATE_HISTORY_URL_TO_REMOVE,
    STATE_TEMP_WHITELIST_ON_RELOAD,
    STATE_DISABLE_UNSUSPEND_ON_RELOAD,
    STATE_SET_AUTODISCARDABLE,
    STATE_SUSPEND_REASON,
    STATE_SCROLL_POS,
    getTabStatePropForTabId,
    setTabStatePropForTabId,

    initialiseTabContentScript,
    rebuildContextMenu,
    getActiveTabStatus,
    calculateTabStatus,

    setIconStatus,
    refreshDefaultIcon,
    getCurrentlyActiveTab,
    openLinkInSuspendedTab,
    toggleSuspendedStateOfHighlightedTab,
    suspendAllTabsInAllWindows,
    handleWindowFocusChanged,
    handleTabFocusChanged,
    queueSessionTimer,
    removeTabIdReferences,
    checkForTriggerUrls,
    handleSuspendedTabStateChanged,
    handleUnsuspendedTabStateChanged,
    cancelInitSuspendedTab: _cancelInitSuspendedTab,
    setIconStatusForActiveTab,
    getCurrentStationaryTabIdByWindowId,
    getCurrentFocusedTabIdByWindowId,
    setCurrentStationaryWindowId,
    setCurrentFocusedWindowId,
    isCharging,
    setCharging,

    isCurrentStationaryTab,
    isCurrentFocusedTab,
    isCurrentActiveTab,
    clearAutoSuspendTimerForTabId,
    resetAutoSuspendTimerForTab,
    resetAutoSuspendTimerForAllTabs,
    getSuspensionToggleHotkey,

    unsuspendTab,
    unsuspendHighlightedTab,
    unwhitelistHighlightedTab,
    requestToggleTempWhitelistStateOfHighlightedTab,
    suspendHighlightedTab,
    suspendAllTabs,
    unsuspendAllTabs,
    suspendSelectedTabs,
    unsuspendSelectedTabs,
    suspendTabGroup,
    unsuspendTabGroup,
    suspendUngroupedTabs,
    unsuspendUngroupedTabs,
    toggleNeverSuspendTabGroup,
    setNeverSuspendTabGroup,
    setTabGroupNeverSuspend,
    getLastTabGroupKey,
    refreshNeverSuspendGroupMenuItems,
    initTabGroupKeyCache,
    handleTabGroupCreated,
    handleTabGroupUpdated,
    handleTabGroupRemoved,
    whitelistHighlightedTab,
    unsuspendAllTabsInAllWindows,
    unsuspendWhitelistedTabs,
    forceSuspendAlwaysListedTabs,
    promptForFilePermissions,

    toggleSuspendStateOfTab,
    requestToggleTempWhitelistStateOfTab,
    whitelistTab,
  };

})();
