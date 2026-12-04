// @ts-check
import  { gsChrome }              from './gsChrome.js';
import  { gsIndexedDb }           from './gsIndexedDb.js';
import  { gsMascot }              from './gsMascot.js';
import  { gsStorage }             from './gsStorage.js';
import  { gsTabCheckManager }     from './gsTabCheckManager.js';
import  { gsTabDiscardManager }   from './gsTabDiscardManager.js';
import  { gsUtils }               from './gsUtils.js';
import  { tgs }                   from './tgs.js';

export const gsSession = (function() {

  const tabsToRestorePerSecond  = 15;
  const tabsToGroupPerSecond    = 50;

  const updateUrl   = chrome.runtime.getURL('update.html');
  const updatedUrl  = chrome.runtime.getURL('updated.html');

  let fileUrlsAccessAllowed  = false;
  let fileHostPermissionGranted = false;
  const FILE_HOST_ORIGIN = 'file:///*';

  // fileUrlsAccessAllowed/fileHostPermissionGranted are per-context module state: each
  // extension page (popup, debug.html, options.html, ...) that imports this module gets
  // its own separate instance, and only background.js's instance ever runs
  // initAsPromised(). tgs.js's calculateTabStatus() is also called directly - not just
  // via message to the background - from popup.js and debug.js, so their own instances
  // need this resolved too (#514 Codex review). Kicked off once at module load, in every
  // context, rather than only inside initAsPromised(); callers that gate on file:// tabs
  // await fileUrlsStateReadyPromise first so they never read the pre-resolution default.
  const fileUrlsStateReadyPromise = initFileUrlsState();

  async function refreshFileUrlsAccessAllowed() {
    await new Promise((resolve) => {
      chrome.extension.isAllowedFileSchemeAccess((isAllowedAccess) => {
        fileUrlsAccessAllowed = isAllowedAccess;
        resolve(null);
      });
    });
  }

  async function initFileUrlsState() {
    await refreshFileUrlsAccessAllowed();
    await refreshFileHostPermissionGranted();
    chrome.permissions.onAdded.addListener(refreshFileHostPermissionGranted);
    chrome.permissions.onRemoved.addListener(refreshFileHostPermissionGranted);
  }

  // Favicon-repair backstop (#474). The startup favicon pass (runStartupChecks ->
  // performTabChecks) can be skipped or cut short on Chromium forks whose onStartup is
  // unreliable, or lost to a service-worker recycle mid-run; background.js's
  // gsStartupOnceRun sentinel only records that startup was *attempted*. These keys track
  // the favicon pass specifically so an independent alarm/event backstop can retry it.
  const FAVICON_REPAIR_ALARM_NAME        = 'tms-favicon-repair-backstop';
  const FAVICON_REPAIR_DONE_KEY          = 'gsFaviconRepairDone';        // chrome.storage.session
  const FAVICON_REPAIR_ATTEMPTS_KEY      = 'gsFaviconRepairAttempts';    // chrome.storage.session
  const FAVICON_REPAIR_CLEAN_STREAK_KEY  = 'gsFaviconRepairCleanStreak'; // chrome.storage.session
  // Pass attempts since the last clean result (or session start) before the backstop
  // gives up, leaving the #449 manual action as the escape hatch. Persisted *before* the
  // pass so a service-worker recycle mid-pass — the loss this backstop targets — still
  // counts; reset to 0 by any clean count, so a healthy install never accumulates.
  const FAVICON_REPAIR_MAX_ATTEMPTS      = 3;
  // Consecutive clean passes required to finalise. >1 so a clean result from an early
  // snapshot — before Chrome has restored a long "continue where you left off" tab set —
  // doesn't mark the whole session repaired and disarm the backstop.
  const FAVICON_REPAIR_CLEAN_CONFIRMATIONS = 2;
  const FAVICON_REPAIR_ALARM_DELAY_MINUTES = 0.5;
  // Minimum gap between cycles: onActivated fires on every tab switch, and without this a
  // full performTabChecks() would run on each one in the window between a cycle finishing
  // and the next alarm. Shorter than the alarm delay, so the alarm is never throttled.
  const FAVICON_REPAIR_MIN_GAP_MS = 15000;
  // The pass+verify promise currently running in this service-worker instance, or null.
  // Concurrent callers await the same one instead of starting a second performTabChecks().
  let _faviconRepairPromise = null;
  let _faviconRepairLastFinishedAt = 0; // Date.now() of the last completed cycle, for the gap above

  async function initAsPromised() {
    // fileUrlsAccessAllowed/fileHostPermissionGranted are already being resolved by the
    // module-load initFileUrlsState() above; just wait for it here too.
    await fileUrlsStateReadyPromise;

    //remove any update screens
    await Promise.all([
      gsUtils.removeTabsByUrlAsPromised(updateUrl),
      gsUtils.removeTabsByUrlAsPromised(updatedUrl),
    ]);

    //handle special event where an extension update is available
    chrome.runtime.onUpdateAvailable.addListener(details => {
      prepareForUpdate(details); //async
    });
    gsUtils.log('gsSession', 'init successful');
  }

  async function prepareForUpdate(newVersionDetails) {
    const currentVersion = chrome.runtime.getManifest().version;
    const newVersion = newVersionDetails.version;

    gsUtils.log( 'gsSession', 'A new version is available: ' + currentVersion + ' -> ' + newVersion );

    let sessionRestorePoint;
    const currentSession = await buildCurrentSession();
    if (currentSession) {
      sessionRestorePoint = await gsIndexedDb.createOrUpdateSessionRestorePoint( currentSession, currentVersion );
    }

    const suspendedTabCount = await gsUtils.getSuspendedTabCount();
    if (!sessionRestorePoint || suspendedTabCount > 0) {

      // show update message in suspended.html page
      // await gsStorage.setOptionAndSync(gsStorage.UPDATE_AVAILABLE, true);

      if (!sessionRestorePoint) {
        await gsChrome.tabsCreate(updateUrl);
      }

      //ensure we don't leave any windows with no unsuspended tabs
      await unsuspendActiveTabInEachWindow();
    }
    else {
      // if there are no suspended tabs then simply install the update immediately
      chrome.runtime.reload();
    }
  }

  async function getSessionId() {
    let gsSessionId = await gsStorage.getStorageJSON('session', 'gsSessionId');
    if (!gsSessionId) {
      gsSessionId = Date.now() + '';
      await gsStorage.saveStorage('session', 'gsSessionId', gsSessionId);
      gsUtils.log('gsSession', 'gsSessionId', gsSessionId);
    }
    return gsSessionId;
  }

  async function buildCurrentSession() {
    const currentWindows    = await gsChrome.windowsGetAll();
    const currentTabGroups  = await gsChrome.tabGroupsGetAll();
    const tabsExist         = currentWindows.some( window => window.tabs && window.tabs.length );
    if (!tabsExist) {
      gsUtils.warning( 'gsSession', 'Failed to build current session. Could not find any tabs.' );
      return null;
    }
    // gsUtils.log('gsSession', 'buildCurrentSession currentTabGroups', currentTabGroups);
    return {
      sessionId: await getSessionId(),
      windows: currentWindows,
      tabGroups: currentTabGroups,
      date: new Date().toISOString(),
    };
  }

  async function updateCurrentSession() {
    // gsUtils.log('gsSession', 'updateCurrentSession');
    const currentSession = await buildCurrentSession();
    if (currentSession) {
      await gsIndexedDb.updateSession(currentSession);
    }
  }

  async function isUpdated() {
    return gsStorage.getStorageJSON('session', 'gsUpdated');
  }

  async function isInitialising() {
    const gsInitialisationMode = await gsStorage.getStorageJSON('session', 'gsInitialisationMode');
    gsUtils.log('isInitialising', gsInitialisationMode);
    return gsInitialisationMode;
  }

  function isFileUrlsAccessAllowed() {
    return fileUrlsAccessAllowed;
  }

  async function refreshFileHostPermissionGranted() {
    fileHostPermissionGranted = await chrome.permissions.contains({ origins: [FILE_HOST_ORIGIN] });
  }

  // Whether file:// tabs are actually suspendable right now: both the browser-level
  // "Allow access to file URLs" toggle and the file:///* host permission grant are
  // required (#514 - having only the toggle on is not enough).
  function isFileUrlsUsable() {
    return fileUrlsAccessAllowed && fileHostPermissionGranted;
  }

  // Await this before a call that gates on isFileUrlsUsable/isFileUrlsAccessAllowed: it
  // both makes sure this context's own copy of the two flags above has resolved at least
  // once (e.g. tgs.calculateTabStatus() called directly from popup.js/debug.js, whose own
  // gsSession instance never runs initAsPromised()), and re-checks the toggle live every
  // call, not only the first. Unlike fileHostPermissionGranted, which chrome.permissions'
  // onAdded/onRemoved keep fresh, there is no change event for the "Allow access to file
  // URLs" toggle - a long-lived context (the background service worker, or this same
  // permissions.html tab left open across a trip to chrome://extensions) would otherwise
  // keep reading a stale snapshot from module load for its entire lifetime (Codex review,
  // #514). The check itself is a cheap local call, so re-running it on every await here
  // costs nothing worth caching against.
  function ensureFileUrlsStateReady() {
    // Refresh both flags here, rather than leaving fileHostPermissionGranted to the
    // separate chrome.permissions.onAdded/onRemoved listeners registered by
    // initFileUrlsState(): those fire independently for the same event with no
    // guaranteed ordering against a caller's own onAdded listener (e.g. background.js's,
    // arming auto-suspend timers for already-open file:// tabs), which could otherwise
    // read fileHostPermissionGranted before that separate listener's own
    // chrome.permissions.contains() call has resolved (Codex review, #514).
    return fileUrlsStateReadyPromise.then(() => Promise.all([
      refreshFileUrlsAccessAllowed(),
      refreshFileHostPermissionGranted(),
    ]));
  }

  async function getUpdateType() {
    return gsStorage.getStorageJSON('session', 'gsUpdateType');
  }

  async function setSynchedSettingsOnInit(gsSyncedSettingsOnInit) {
    gsStorage.saveStorage('session', 'gsSyncedSettingsOnInit', gsSyncedSettingsOnInit);
  }

  async function runStartupChecks() {
    await gsStorage.saveStorage('session', 'gsInitialisationMode', true);

    const currentSessionTabs = await gsChrome.tabsQuery();
    const curVersion = chrome.runtime.getManifest().version;
    const gsStartupLastVersion = await gsStorage.fetchLastVersion();
    gsUtils.log('gsSession',`

    ------------------------------------------------
    runStartupChecks
    Current version:  ${curVersion}
    Last version:     ${gsStartupLastVersion}
    ------------------------------------------------
    Open tabs:
    `, currentSessionTabs);

    if (chrome.extension.inIncognitoContext) {
      // do nothing if in incognito context
      // startupType = 'Incognito';
    } else if (gsStartupLastVersion === curVersion) {
      gsUtils.log('gsSession', 'HANDLING NORMAL STARTUP');
      // startupType = 'Restart';
      await handleNormalStartup(currentSessionTabs, curVersion);
    } else if (!gsStartupLastVersion || gsStartupLastVersion === '0.0.0') {
      gsUtils.log('gsSession', 'HANDLING NEW INSTALL');
      // startupType = 'Install';
      await handleNewInstall(curVersion);
    } else {
      gsUtils.log('gsSession', 'HANDLING UPDATE');
      // startupType = 'Update';
      await handleUpdate(currentSessionTabs, curVersion, gsStartupLastVersion);
    }

    // performTabChecks() here is startup's own mandatory responsiveness / discarded-tab
    // recovery pass on the post-crash-recovery tab set, and also this browser session's
    // first favicon-repair cycle. First await any backstop cycle already running so the
    // two don't overlap (gsTabQueue would double-run a tab); then run the mandatory
    // cycle, which always performs the pass — even if a backstop cycle already finalised,
    // or the min-gap throttle would otherwise skip it — while skipping the favicon
    // bookkeeping in the finalised case. gsInitialisationMode must stay true until this
    // pass finishes (gsTabCheckManager.getUpdatedTab()'s discarded-tab recovery is gated
    // on isInitialising()).
    if (isFaviconRepairInFlight()) {
      await _faviconRepairPromise;
    }
    await runFaviconRepairCycle('startupChecks', { runPass: true, mandatory: true });

    // Ensure currently focused tab is initialised correctly if suspended
    const currentWindowActiveTabs = await gsChrome.tabsQuery({ active: true, currentWindow: true, });
    if (currentWindowActiveTabs.length > 0) {
      gsTabCheckManager.queueTabCheck(currentWindowActiveTabs[0]);
    }

    updateCurrentSession(); //async
    await gsStorage.saveStorage('session', 'gsInitialisationMode', false);
  }


  //make sure the contentscript / suspended script of each tab is responsive
  async function performTabChecks() {
    const initStartTime = Date.now();
    gsUtils.log('gsSession',`

    ------------------------------------------------
    Checking tabs for responsiveness...
    ------------------------------------------------
    `);

    const postRecoverySessionTabs = await gsChrome.tabsQuery();
    gsUtils.log( 'gsSession', 'postRecoverySessionTabs:', postRecoverySessionTabs );

    const tabCheckResults = await gsTabCheckManager.performInitialisationTabChecks( postRecoverySessionTabs );
    const totalTabCheckCount = tabCheckResults.length;
    const successfulTabChecksCount = tabCheckResults.filter(
      o => o === gsUtils.STATUS_SUSPENDED || o === gsUtils.STATUS_DISCARDED,
    ).length;

    const startupTabCheckTimeTakenInSeconds = Math.floor( (Date.now() - initStartTime) / 1000 );
    gsUtils.log('gsSession',`

    ------------------------------------------------
    Checking tabs finished. Time taken: ${startupTabCheckTimeTakenInSeconds} sec
    ${successfulTabChecksCount} / ${totalTabCheckCount} initialised successfully
    ------------------------------------------------
    `);

    return { total: totalTabCheckCount, successful: successfulTabChecksCount };
  }

  // Count open suspended tabs whose favicon is one performTabChecks() can actually fix:
  // missing (favEmpty) or the TMS extension icon (favExtension, the #474 symptom). A
  // valid-but-generic data: favicon (favDefault) is a separate known limitation handled
  // by Tab Health, so it is deliberately not counted here. gsMascot.resolveBothUrls()
  // matches both the current and the legacy-mascot extension-icon URL regardless of the
  // gsLegacyMascot setting: a tab can still carry the other variant after the option was
  // toggled, and gsFavicon's repair path rejects both to match.
  async function countTabsWithBrokenSuspendedFavicon() {
    const extensionFaviconUrls = gsMascot.resolveBothUrls('img/ic_suspendy_16x16.webp');
    const tabs = await gsChrome.tabsQuery();
    let broken = 0;
    for (const tab of tabs) {
      // A discarded placeholder is left asleep on purpose (#523): no pass loads it, so its
      // favicon stays the extension's until the user visits it. Counting it would spend
      // the backstop's attempts on tabs it cannot repair.
      if (!gsUtils.isSuspendedTab(tab) || gsUtils.isDiscardedTab(tab)) continue;
      const fav = tab.favIconUrl;
      if (!fav || extensionFaviconUrls.includes(fav)) broken++;
    }
    return broken;
  }

  function isFaviconRepairInFlight() {
    return _faviconRepairPromise !== null;
  }

  function armFaviconRepairAlarm() {
    chrome.alarms.create(FAVICON_REPAIR_ALARM_NAME, { delayInMinutes: FAVICON_REPAIR_ALARM_DELAY_MINUTES });
  }

  async function finaliseFaviconRepair(logLine) {
    await gsStorage.saveStorage('session', FAVICON_REPAIR_DONE_KEY, true);
    chrome.alarms.clear(FAVICON_REPAIR_ALARM_NAME);
    gsUtils.log('gsSession', `favicon repair: ${logLine}`);
  }

  // One favicon-repair cycle: a performTabChecks() pass, a settle delay, then a
  // broken-favicon count and the bookkeeping that decides finalise / retry / give up.
  // Serialised per service-worker instance through _faviconRepairPromise: a caller
  // arriving while a cycle runs gets that same promise back rather than starting a second
  // performTabChecks() (gsTabQueue would otherwise let a second executor start for a tab
  // already in flight).
  //   - the attempt counter is persisted BEFORE the pass and re-checked against
  //     FAVICON_REPAIR_MAX_ATTEMPTS at entry, so a service-worker recycle mid-pass still
  //     counts and repeated recycling can't bypass the cap
  //   - broken > 0 / pass threw  -> reset the clean streak, re-arm the alarm (or finalise
  //     if the pre-pass counter already hit the cap)
  //   - broken === 0             -> reset the attempt counter, bump the clean streak, and
  //     finalise only after FAVICON_REPAIR_CLEAN_CONFIRMATIONS consecutive clean cycles
  //     so a clean snapshot taken before a long session's tabs have all restored doesn't
  //     disarm the backstop prematurely; otherwise re-arm and re-check
  // `mandatory` (runStartupChecks only): bypass the min-gap throttle and run the pass
  // even once finalised — it is startup's own responsiveness / discarded-tab-recovery
  // check on the post-crash-recovery tab set — while skipping the bookkeeping when
  // already finalised. Only a failure of the pass ITSELF is rethrown to the caller.
  function runFaviconRepairCycle(reason, { runPass = true, mandatory = false } = {}) {
    if (_faviconRepairPromise) return _faviconRepairPromise;
    if (!mandatory && Date.now() - _faviconRepairLastFinishedAt < FAVICON_REPAIR_MIN_GAP_MS) {
      // Too soon after the last cycle (e.g. rapid tab switching); defer to the alarm
      // rather than running another full pass now. Only arm one if none is pending —
      // re-arming on every tab switch would keep pushing the alarm out of reach.
      return chrome.alarms.get(FAVICON_REPAIR_ALARM_NAME).then((existing) => {
        if (!existing) armFaviconRepairAlarm();
      });
    }
    _faviconRepairPromise = (async () => {
      let finalised = false;
      let passSucceeded = !runPass; // true once performTabChecks() has returned cleanly;
                                    // distinguishes a pass failure (rethrow if mandatory)
                                    // from a later favicon-only failure (always swallow)
      try {
        // In the split-incognito service worker, chrome.tabs.query() sees only incognito
        // tabs but chrome.storage.session is shared with the regular profile's worker —
        // so its clean (often empty) snapshots must not touch the shared attempt / streak
        // / done state, or they'd finalise the backstop out from under the regular worker.
        // The pass itself still runs (it is also startup's responsiveness check); all
        // bookkeeping below is skipped, same as the already-finalised case.
        finalised = chrome.extension.inIncognitoContext
          || Boolean(await gsStorage.getStorage('session', FAVICON_REPAIR_DONE_KEY));
        if (finalised && !mandatory) return;

        if (!finalised) {
          const priorAttempts = Number(await gsStorage.getStorage('session', FAVICON_REPAIR_ATTEMPTS_KEY)) || 0;
          if (priorAttempts >= FAVICON_REPAIR_MAX_ATTEMPTS) {
            await finaliseFaviconRepair(`${reason}: ${priorAttempts} attempts since last clean, standing down (use "Repair favicons now")`);
            if (!mandatory) return;
            finalised = true;
          } else {
            // Persist the attempt before the pass, so a recycle during performTabChecks()
            // or the settle delay is still counted by the next worker.
            await gsStorage.saveStorage('session', FAVICON_REPAIR_ATTEMPTS_KEY, priorAttempts + 1);
          }
        }

        if (runPass) await performTabChecks();
        passSucceeded = true;

        if (finalised) return; // mandatory startup pass done; no bookkeeping to do

        await gsUtils.setTimeout(1500); // let Chrome surface the refreshed favIconUrls
        const brokenCount = await countTabsWithBrokenSuspendedFavicon();
        if (brokenCount > 0) {
          await gsStorage.saveStorage('session', FAVICON_REPAIR_CLEAN_STREAK_KEY, 0);
          armFaviconRepairAlarm();
          gsUtils.log('gsSession', `favicon repair (${reason}): ${brokenCount} tab(s) still broken, retry armed`);
          return;
        }

        await gsStorage.saveStorage('session', FAVICON_REPAIR_ATTEMPTS_KEY, 0); // clean: reset the budget
        const cleanStreak = (Number(await gsStorage.getStorage('session', FAVICON_REPAIR_CLEAN_STREAK_KEY)) || 0) + 1;
        await gsStorage.saveStorage('session', FAVICON_REPAIR_CLEAN_STREAK_KEY, cleanStreak);
        if (cleanStreak >= FAVICON_REPAIR_CLEAN_CONFIRMATIONS) {
          await finaliseFaviconRepair(`${reason}: ${cleanStreak} consecutive clean passes, all suspended-tab favicons OK`);
        } else {
          armFaviconRepairAlarm();
          gsUtils.log('gsSession', `favicon repair (${reason}): clean ${cleanStreak}/${FAVICON_REPAIR_CLEAN_CONFIRMATIONS}, re-checking after restores settle`);
        }
      }
      catch (error) {
        gsUtils.error('gsSession', `favicon repair (${reason}) cycle failed`, error);
        if (!finalised) {
          // A failed cycle leaves the tab set uncertain — reset the clean streak so a
          // single clean cycle after it can't be counted as the second confirmation.
          // The attempt was already persisted before the pass, so a persistent failure
          // still walks toward the cap. Just keep a retry scheduled.
          await gsStorage.saveStorage('session', FAVICON_REPAIR_CLEAN_STREAK_KEY, 0);
          armFaviconRepairAlarm();
        }
        // Only a failure of the mandatory pass itself is the caller's to see — it must
        // stop runStartupChecks() from clearing gsInitialisationMode before its
        // responsiveness / discarded-tab recovery has run. A later favicon-only failure
        // (verify, bookkeeping) must NOT strand initialisation, so it is swallowed here.
        if (mandatory && !passSucceeded) throw error;
      }
      finally {
        _faviconRepairLastFinishedAt = Date.now();
        _faviconRepairPromise = null;
      }
    })();
    return _faviconRepairPromise;
  }

  // onStartup-independent backstop entry point for the alarm and onActivated triggers.
  // A no-op once FAVICON_REPAIR_DONE_KEY is set (so installs where onStartup works see no
  // extra work once the backstop has confirmed clean), and in the split-incognito worker
  // (it shares chrome.storage.session with the regular profile but sees only incognito
  // tabs — the regular worker owns the backstop).
  async function ensureFaviconRepairForSession(reason) {
    if (chrome.extension.inIncognitoContext) return;
    if (await gsStorage.getStorage('session', FAVICON_REPAIR_DONE_KEY)) return;
    await runFaviconRepairCycle(reason, { runPass: true });
    // This runs off the consumed one-shot alarm (or an onActivated). If the cycle above
    // coalesced into an in-flight manual repairFaviconsNow() — which does no bookkeeping
    // and no re-arm — or otherwise left the backstop unfinalised with nothing scheduled,
    // make sure a retry is still queued. Idempotent: a normal non-finalising cycle has
    // already armed one, a finalising cycle set the done flag.
    if (!(await gsStorage.getStorage('session', FAVICON_REPAIR_DONE_KEY))) {
      const existing = await chrome.alarms.get(FAVICON_REPAIR_ALARM_NAME);
      if (!existing) armFaviconRepairAlarm();
    }
  }

  // Manual "Repair favicons now" (#449 debug action). Serialised against the backstop's
  // own cycles through the same _faviconRepairPromise so the two can't run
  // performTabChecks() concurrently, but deliberately does NOT touch the streak / failure
  // / done bookkeeping — it's a user-forced repair, wanted even after the backstop has
  // stood down. Returns performTabChecks()'s { total, successful } for debug.html.
  async function repairFaviconsNow() {
    // Wait out any in-flight cycle. Swallow its rejection — a mandatory startup cycle
    // rethrows, and that failure is runStartupChecks()'s to surface, not this action's.
    while (_faviconRepairPromise) {
      await _faviconRepairPromise.catch(() => {});
    }
    _faviconRepairPromise = (async () => {
      try {
        return await performTabChecks();
      }
      finally {
        _faviconRepairLastFinishedAt = Date.now();
        _faviconRepairPromise = null;
      }
    })();
    return _faviconRepairPromise;
  }

  async function handleNormalStartup(currentSessionTabs, curVersion) {
    // "Normal" startup means the manifest version matches our last stored version
    // So, clear the UPDATE_AVAILABLE flag
    await gsStorage.setOptionAndSync(gsStorage.UPDATE_AVAILABLE, false);

    const shouldRecoverTabs = await checkForCrashRecovery(currentSessionTabs);
    if (shouldRecoverTabs) {
      const lastExtensionRecoveryTimestamp = await gsStorage.fetchLastExtensionRecoveryTimestamp();
      const hasCrashedRecently =
        lastExtensionRecoveryTimestamp &&
        Date.now() - lastExtensionRecoveryTimestamp < 1000 * 60 * 5;
      gsStorage.setLastExtensionRecoveryTimestamp(Date.now());

      if (!hasCrashedRecently) {
        //if this is the first recent crash, then automatically recover lost tabs
        await recoverLostTabs();
      } else {
        //otherwise show the recovery page
        const recoveryUrl = chrome.runtime.getURL('recovery.html');
        await gsChrome.tabsCreate(recoveryUrl);
        //hax0r: wait for recovery tab to finish loading before returning
        //this is so we remain in 'recoveryMode' for a bit longer, preventing
        //the sessionUpdate code from running when this tab gains focus
        await gsUtils.setTimeout(2000);
      }
    } else {
      await gsIndexedDb.trimDbItems(await readRecentSessionsMax());
    }
  }

  // A setting that cannot be read must not stop the trim: fall back to the default.
  async function readRecentSessionsMax() {
    try {
      return await gsStorage.getRecentSessionsMax();
    } catch (e) {
      gsUtils.warning('gsSession', 'Could not read the recent sessions limit, using the default', e);
      return gsStorage.RECENT_SESSIONS_MAX_DEFAULT;
    }
  }

  async function handleNewInstall(curVersion) {
    gsStorage.setLastVersion(curVersion);

    // Try to determine if this is a new install for the computer or for the whole profile
    // If settings sync contains non-default options, then we can assume it's only
    // a new install for this computer
    const gsSyncedSettingsOnInit = await gsStorage.getStorageJSON('session', 'gsSyncedSettingsOnInit');
    if (
      !gsSyncedSettingsOnInit ||
      Object.keys(gsSyncedSettingsOnInit).length === 0
    ) {
      //show welcome message
      const optionsUrl = chrome.runtime.getURL('options.html?firstTime');
      await gsChrome.tabsCreate(optionsUrl);
    }
  }

  async function handleUpdate(currentSessionTabs, curVersion, lastVersion) {
    gsUtils.log('gsSession', 'handleUpdate');
    gsStorage.setLastVersion(curVersion);
    const lastVersionParts = lastVersion.split('.');
    const curVersionParts = curVersion.split('.');
    let gsUpdateType = null;
    if (lastVersionParts.length >= 2 && curVersionParts.length >= 2) {
      if (parseInt(curVersionParts[0]) > parseInt(lastVersionParts[0])) {
        gsUpdateType = 'major';
      }
      else if (parseInt(curVersionParts[1]) > parseInt(lastVersionParts[1])) {
        gsUpdateType = 'minor';
      }
      else {
        gsUpdateType = 'patch';
      }
    }
    if (gsUpdateType) {
      await gsStorage.saveStorage('session', 'gsUpdateType', gsUpdateType);
    }

    const sessionRestorePoint = await gsIndexedDb.fetchSessionRestorePoint(
      lastVersion,
    );
    if (!sessionRestorePoint) {
      const lastSession = await gsIndexedDb.fetchLastSession();
      if (lastSession) {
        await gsIndexedDb.createOrUpdateSessionRestorePoint(
          lastSession,
          lastVersion,
        );
      } else {
        gsUtils.error(
          'gsSession',
          'No session restore point found, and no lastSession exists!',
        );
      }
    }

    await gsUtils.removeTabsByUrlAsPromised(updateUrl);
    await gsUtils.removeTabsByUrlAsPromised(updatedUrl);

    await gsIndexedDb.performMigration(lastVersion);
    const shouldRecoverTabs = await checkForCrashRecovery(currentSessionTabs);
    let gsUpdated = false;
    if (shouldRecoverTabs) {
      await gsUtils.createTabAndWaitForFinishLoading(updatedUrl, 10000);

      await recoverLostTabs();
      gsUpdated = true;

      //update updated views
      const contexts = await gsChrome.contextsGetByViewName('updated');
      if (contexts.length > 0) {
        for (const context of contexts) {
          if (context.tabId) {
            chrome.tabs.sendMessage(context.tabId, { action: 'toggleUpdated', tabId: context.tabId });
          }
        }
      }
      else {
        await gsUtils.removeTabsByUrlAsPromised(updatedUrl);
        await gsChrome.tabsCreate({ url: updatedUrl });
      }
    }
    else {
      gsUpdated = true;
      await gsChrome.tabsCreate({ url: updatedUrl });
    }
    if (gsUpdated) {
      await gsStorage.saveStorage('session', 'gsUpdated', gsUpdated);
    }
  }

  // This function is used only for testing
  async function triggerDiscardOfAllTabs() {
    await new Promise(resolve => {
      chrome.tabs.query({ active: false, discarded: false }, function(tabs) {
        for (let i = 0; i < tabs.length; ++i) {
          if (tabs[i] === undefined || gsUtils.isSpecialTab(tabs[i])) {
            continue;
          }
          gsTabDiscardManager.queueTabForDiscard(tabs[i]);
        }
        resolve(null);
      });
    });
  }

  async function checkForCrashRecovery(currentSessionTabs) {
    gsUtils.log( 'gsSession', 'Checking for crash recovery: ' + new Date().toISOString() );

    //try to detect whether the extension has crashed as apposed to chrome restarting
    //if it is an extension crash, then in theory all suspended tabs will be gone
    //and all normal tabs will still exist with the same ids
    const currentSessionSuspendedTabs = currentSessionTabs.filter(
      tab => !gsUtils.isSpecialTab(tab) && gsUtils.isSuspendedTab(tab),
    );
    const currentSessionNonExtensionTabs = currentSessionTabs.filter(
      o => o.url.indexOf(chrome.runtime.id) === -1,
    );

    if (currentSessionSuspendedTabs.length > 0) {
      gsUtils.log(
        'gsSession',
        'Aborting tab recovery. Browser has open suspended tabs.' +
        ' Assuming user has "On start-up -> Continue where you left off" set' +
        ' or is restarting with suspended pinned tabs.',
      );
      return false;
    }

    const lastSession = await gsIndexedDb.fetchLastSession();
    if (!lastSession) {
      gsUtils.log( 'gsSession', 'Aborting tab recovery. Could not find last session.' );
      return false;
    }
    gsUtils.log('gsSession', 'lastSession: ', lastSession);

    const lastSessionTabs = lastSession.windows.reduce(
      (a, o) => a.concat(o.tabs),
      [],
    );
    const lastSessionSuspendedTabs = lastSessionTabs.filter(o =>
      gsUtils.isSuspendedTab(o),
    );
    const lastSessionNonExtensionTabs = lastSessionTabs.filter(
      o => o.url.indexOf(chrome.runtime.id) === -1,
    );

    if (lastSessionSuspendedTabs.length === 0) {
      gsUtils.log( 'gsSession', 'Aborting tab recovery. Last session contained no suspended tabs.' );
      return false;
    }

    // Match against all tabIds from last session here, not just non-extension tabs
    // as there is a chance during tabInitialisation of a suspended tab getting reloaded
    // directly and hence keeping its tabId (ie: file:// tabs)
    // We can't match directly for chrome://newtab any more, since we have lots of chromium browsers using alternate internal protocol strings
    /**
     * @param {chrome.tabs.Tab} tab
     * @returns {boolean}
     */
    function matchingTabExists(tab) {
      const url = String(tab.url);
      if (tab.index === 0 && !(url.match(/^(file|http|https):\/\//i)) && url.match(/:\/\/newtab/i)) return false;
      return lastSessionTabs.some((o) => o.id === tab.id && o.url === tab.url);
    }

    const matchingTabIdsCount = currentSessionNonExtensionTabs.reduce(
      (a, o) => (matchingTabExists(o) ? a + 1 : a),
      0,
    );
    const maxMatchableTabsCount = Math.max(
      lastSessionNonExtensionTabs.length,
      currentSessionNonExtensionTabs.length,
    );
    gsUtils.log( 'gsSession', matchingTabIdsCount + ' / ' + maxMatchableTabsCount + ' tabs have the same id between the last session and the current session.' );
    if (
      matchingTabIdsCount === 0 ||
      maxMatchableTabsCount - matchingTabIdsCount > 1
    ) {
      gsUtils.log('gsSession', 'Aborting tab recovery. Tab IDs do not match.');
      return false;
    }

    return true;
  }

  async function recoverLostTabs() {
    const lastSession = await gsIndexedDb.fetchLastSession();
    if (!lastSession) {
      return;
    }

    const recoveryStartTime = Date.now();
    gsUtils.log('gsSession',`

    ------------------------------------------------
    Recovery mode started.
    ------------------------------------------------
    `);
    gsUtils.log('gsSession', 'lastSession: ', lastSession);
    gsUtils.removeInternalUrlsFromSession(lastSession);

    const currentWindows = await gsChrome.windowsGetAll();
    const matchedCurrentWindowBySessionWindowId = matchCurrentWindowsWithLastSessionWindows( lastSession.windows, currentWindows );

    //attempt to automatically restore any lost tabs/windows in their proper positions
    const lastFocusedWindow = await gsChrome.windowsGetLastFocused();
    const lastFocusedWindowId = lastFocusedWindow ? lastFocusedWindow.id : null;
    for (let sessionWindow of lastSession.windows) {
      const matchedCurrentWindow = matchedCurrentWindowBySessionWindowId[sessionWindow.id];
      await restoreSessionWindow(sessionWindow, matchedCurrentWindow, lastSession.tabGroups, 0);
    }
    if (lastFocusedWindowId) {
      await gsChrome.windowsUpdate(lastFocusedWindowId, { focused: true });
    }

    const startupRecoveryTimeTakenInSeconds = Math.floor( (Date.now() - recoveryStartTime) / 1000 );
    gsUtils.log('gsSession', `

    ------------------------------------------------
    Recovery mode finished. Time taken: ${startupRecoveryTimeTakenInSeconds} sec
    ------------------------------------------------
    `);
    updateCurrentSession(); //async
  }

  //try to match session windows with currently open windows
  function matchCurrentWindowsWithLastSessionWindows( unmatchedSessionWindows, unmatchedCurrentWindows ) {
    const matchedCurrentWindowBySessionWindowId = {};

    //if there is a current window open that matches the id of the session window id then match it
    unmatchedSessionWindows.slice().forEach(function(sessionWindow) {
      const matchingCurrentWindow = unmatchedCurrentWindows.find(function( window ) {
        return window.id === sessionWindow.id;
      });
      if (matchingCurrentWindow) {
        matchedCurrentWindowBySessionWindowId[ sessionWindow.id ] = matchingCurrentWindow;
        //remove from unmatchedSessionWindows and unmatchedCurrentWindows
        unmatchedSessionWindows = unmatchedSessionWindows.filter(function( window ) {
          return window.id !== sessionWindow.id;
        });
        unmatchedCurrentWindows = unmatchedCurrentWindows.filter(function( window ) {
          return window.id !== matchingCurrentWindow.id;
        });
      }
    });

    if ( unmatchedSessionWindows.length === 0 || unmatchedCurrentWindows.length === 0 ) {
      return matchedCurrentWindowBySessionWindowId;
    }

    //if we still have session windows that haven't been matched to a current window then attempt matching based on tab urls
    let tabMatchingObjects = generateTabMatchingObjects( unmatchedSessionWindows, unmatchedCurrentWindows );

    //find the tab matching objects with the highest tabMatchCounts
    while ( unmatchedSessionWindows.length > 0 && unmatchedCurrentWindows.length > 0 ) {
      const maxTabMatchCount = Math.max(
        ...tabMatchingObjects.map(function(o) {
          return o.tabMatchCount;
        }),
      );
      const bestTabMatchingObject = tabMatchingObjects.find(function(o) {
        return o.tabMatchCount === maxTabMatchCount;
      });

      matchedCurrentWindowBySessionWindowId[ bestTabMatchingObject.sessionWindow.id ] = bestTabMatchingObject.currentWindow;

      //remove from unmatchedSessionWindows and unmatchedCurrentWindows
      const unmatchedSessionWindowsLengthBefore = unmatchedSessionWindows.length;
      unmatchedSessionWindows = unmatchedSessionWindows.filter(function( window ) {
        return window.id !== bestTabMatchingObject.sessionWindow.id;
      });
      unmatchedCurrentWindows = unmatchedCurrentWindows.filter(function( window ) {
        return window.id !== bestTabMatchingObject.currentWindow.id;
      });
      gsUtils.log( 'gsUtils', 'Matched with tab count of ' + maxTabMatchCount, bestTabMatchingObject.sessionWindow, bestTabMatchingObject.currentWindow );

      //remove from tabMatchingObjects
      tabMatchingObjects = tabMatchingObjects.filter(function(o) {
        return (
          (o.sessionWindow !== bestTabMatchingObject.sessionWindow) &&
          (o.currentWindow !== bestTabMatchingObject.currentWindow)
        );
      });

      //safety check to make sure we dont get stuck in infinite loop. should never happen though.
      if ( unmatchedSessionWindows.length >= unmatchedSessionWindowsLengthBefore ) {
        break;
      }
    }

    return matchedCurrentWindowBySessionWindowId;
  }

  function generateTabMatchingObjects(sessionWindows, currentWindows) {
    const unsuspendedSessionUrlsByWindowId = {};
    sessionWindows.forEach(function(sessionWindow) {
      unsuspendedSessionUrlsByWindowId[sessionWindow.id] = new Set();
      sessionWindow.tabs.forEach(function(curTab) {
        if (gsUtils.isNormalTab(curTab)) {
          unsuspendedSessionUrlsByWindowId[sessionWindow.id].add(curTab.url);
        }
      });
    });
    const unsuspendedCurrentUrlsByWindowId = {};
    currentWindows.forEach(function(currentWindow) {
      unsuspendedCurrentUrlsByWindowId[currentWindow.id] = [];
      currentWindow.tabs.forEach(function(curTab) {
        if (gsUtils.isNormalTab(curTab)) {
          unsuspendedCurrentUrlsByWindowId[currentWindow.id].push(curTab.url);
        }
      });
    });

    const tabMatchingObjects = [];
    sessionWindows.forEach(function(sessionWindow) {
      currentWindows.forEach(function(currentWindow) {
        const unsuspendedSessionUrls =
          unsuspendedSessionUrlsByWindowId[sessionWindow.id];
        const unsuspendedCurrentUrls =
          unsuspendedCurrentUrlsByWindowId[currentWindow.id];
        const matchCount = unsuspendedCurrentUrls.filter(function(url) {
          return unsuspendedSessionUrls.has(url);
        }).length;
        tabMatchingObjects.push({
          tabMatchCount: matchCount,
          sessionWindow: sessionWindow,
          currentWindow: currentWindow,
        });
      });
    });

    return tabMatchingObjects;
  }

  // suspendMode controls whether the tabs are restored as suspended or unsuspended
  // 0: Leave the urls as they are (suspended stay suspended, unsuspended stay unsuspended)
  // 1: Open all unsuspended tabs as suspended
  // 2: Open all suspended tabs as unsuspended
  async function restoreSessionWindow( sessionWindow, existingWindow, sessionTabGroups, suspendMode ) {

    if (sessionWindow.tabs.length === 0) {
      gsUtils.log('gsUtils', 'SessionWindow contains no tabs to restore');
    }

    const delay       = 1000 / tabsToRestorePerSecond;
    const tabPromises = [];

    let   targetWindowId;
    let   placeholderTab;

    if (existingWindow) {
      // if we have been provided with a current window to recover into
      gsUtils.log( 'gsUtils', 'Restoring into existingWindow: ', sessionWindow, existingWindow );

      const currentTabIds   = new Set();
      const currentTabUrls  = new Set();
      for (const currentTab of existingWindow.tabs) {
        currentTabIds.add(currentTab.id);
        currentTabUrls.add(currentTab.url);
      }

      for (const [i, sessionTab] of sessionWindow.tabs.entries()) {
        //if current tab does not exist then recreate it
        if ( !gsUtils.isSpecialTab(sessionTab) && !currentTabUrls.has(sessionTab.url) && !currentTabIds.has(sessionTab.id) ) {
          tabPromises.push(
            createNewTabAsPromised({ delay: i * delay, windowId: existingWindow.id, index: sessionTab.index, sessionTab, suspendMode })
          );
        }
      }
      targetWindowId = existingWindow.id;
    }
    else {
      // else restore entire window
      gsUtils.log( 'gsUtils', 'Restoring into new sessionWindow: ', sessionWindow, );

      // Create new window. Important: do not pass in all urls to chrome.windows.create
      // If you load too many windows (or tabs?) like this, then it seems to blow
      // out the GPU memory in the chrome task manager
      // TODO: Report chrome bug
      const restoringUrl    = chrome.runtime.getURL('restoring-window.html');
      const newWindow       = await gsUtils.createWindowAndWaitForFinishLoading( { url: restoringUrl, focused: false }, 500 );
      placeholderTab        = newWindow.tabs[0];
      await gsChrome.tabsUpdate(placeholderTab.id, { pinned: true });

      for (const [i, sessionTab] of sessionWindow.tabs.entries()) {
        tabPromises.push(
          createNewTabAsPromised({ delay: i * delay, windowId: newWindow.id, index: i + 1, sessionTab, suspendMode })
        );
      }
      targetWindowId = newWindow.id;
    }

    // gsUtils.log('gsSession', 'restoreSessionWindow before Promise.all', tabPromises.length);
    const allNewTabs = await Promise.all(tabPromises);
    // gsUtils.log('gsSession', 'restoreSessionWindow after  Promise.all', allNewTabs);

    if (placeholderTab) {
      await gsChrome.tabsRemove(placeholderTab.id);
    }

    // After all tabs have been created, we can assign them to groups
    // We can't create groups on the fly because the new tabs are asynchronous and they'll all create unique groups
    // tabPromises.length = 0;
    const currentTabGroupsMap = await gsChrome.tabGroupsMap();
    const sessionTabGroupsMap = await gsChrome.tabGroupsMap(sessionTabGroups);
    const groupDelay          = 1000 / tabsToGroupPerSecond;
    for (const pair of allNewTabs) {
      const newTabId = pair.newTab?.id;
      if (newTabId && pair.sessionTab.groupId > 0) {
        await gsUtils.setTimeout(groupDelay);
        await assignTabGroupFromSession(targetWindowId, newTabId, pair.sessionTab.groupId, currentTabGroupsMap, sessionTabGroupsMap);
      }
    }

  }

  /**
   * @param { {
   *    delay       : number
   *    windowId    : number
   *    index       : number
   *    sessionTab  : chrome.tabs.Tab
   *    suspendMode : number
   * } } param
   * @returns { Promise<{ sessionTab: chrome.tabs.Tab, newTab: chrome.tabs.Tab | null }> }
   */
  async function createNewTabAsPromised({ delay, windowId, index, sessionTab, suspendMode }) {
    return new Promise(async (resolve) => {
      await gsUtils.setTimeout(delay);
      const newTab = await createNewTabFromSessionTab( sessionTab, windowId, index, suspendMode );
      resolve({sessionTab, newTab});
    });
  }

  /**
   * @param { number } windowId
   * @param { number } newTabId
   * @param { number } sessionTabGroupId
   * @param { Record<number, chrome.tabGroups.TabGroup> } currentTabGroupsMap
   * @param { Record<number, chrome.tabGroups.TabGroup> } sessionTabGroupsMap
   */
  async function assignTabGroupFromSession(windowId, newTabId, sessionTabGroupId, currentTabGroupsMap, sessionTabGroupsMap) {
    // gsUtils.log('gsUtils', 'assignTabGroupFromSession', newTabId, sessionTabGroupId, currentTabGroupsMap, sessionTabGroupsMap );
    if (sessionTabGroupId > 0) {

        /** @type chrome.tabGroups.TabGroup */
      const sessionTabGroupFromCurrentMap = currentTabGroupsMap[sessionTabGroupId];
      if (sessionTabGroupFromCurrentMap) {
        // The session tab group id exists in the current set, so use it!
        // gsUtils.log('gsUtils', 'assignTabGroupFromSession add to existing group', sessionTabGroupFromCurrentMap.title );
        await gsChrome.tabsGroup([newTabId], windowId, sessionTabGroupFromCurrentMap.id);
      }
      else {
        // The session tab group id does not exist
        // So, assign the tab to a new group
        const newGroupId = await gsChrome.tabsGroup([newTabId], windowId);
        // gsUtils.log('gsUtils', 'assignTabGroupFromSession newGroupId', newGroupId );
        // Then, style the group
        /** @type chrome.tabGroups.TabGroup */
        const sessionTabGroup = sessionTabGroupsMap[sessionTabGroupId];
        await gsChrome.tabGroupsUpdate(newGroupId, {
          collapsed : sessionTabGroup.collapsed,
          color     : sessionTabGroup.color,
          title     : sessionTabGroup.title,
        });
        // Finally we Map the sessionTabGroupId to the newGroupId, so any other tabs with sessionTabGroupId are grouped together
        sessionTabGroup.id = newGroupId;
        currentTabGroupsMap[sessionTabGroupId] = sessionTabGroup;
        // NOTE: We do not group simply by name / title here, as they are not unique
      }

    }
  }

  async function createNewTabFromSessionTab( sessionTab, windowId, index, suspendMode ) {
    let url = sessionTab.url;
    if (suspendMode === 1 && gsUtils.isNormalTab(sessionTab)) {
      url = gsUtils.generateSuspendedUrl(sessionTab.url, sessionTab.title);
    } else if (suspendMode === 2 && gsUtils.isSuspendedTab(sessionTab)) {
      url = gsUtils.getOriginalUrl(sessionTab.url);
    }
    const newTab = await gsChrome.tabsCreate({ windowId: windowId, url: url, index: index, pinned: sessionTab.pinned, active: false });

    // gsUtils.log('gsUtils', 'createNewTabFromSessionTab sessionTab', sessionTab );
    // gsUtils.log('gsUtils', 'createNewTabFromSessionTab newTab', newTab );

    // Update recovery view (if it exists)
    // const contexts = await gsChrome.contextsGetByViewName('recovery');
    // for (const context of contexts) {
    //   // chrome.tabs.sendMessage(context.tabId, { action: 'updateCommand', tabId: context.tabId });
    //   // @TODO update recovery page to receive a message instead of this direct call
    //   // view.exports.removeTabFromList(newTab);
    // }
    return newTab;
  }

  async function unsuspendActiveTabInEachWindow() {
    const activeTabs = await gsChrome.tabsQuery({ active: true });
    const suspendedActiveTabs = activeTabs.filter(tab =>
      gsUtils.isSuspendedTab(tab),
    );
    if (suspendedActiveTabs.length === 0) {
      return;
    }
    for (const suspendedActiveTab of suspendedActiveTabs) {
      await tgs.unsuspendTab(suspendedActiveTab);
    }
    await gsUtils.setTimeout(1000);
    await unsuspendActiveTabInEachWindow();
  }

  return {
    initAsPromised,
    runStartupChecks,
    getSessionId,
    buildCurrentSession,
    updateCurrentSession,
    isInitialising,
    isUpdated,
    isFileUrlsAccessAllowed,
    isFileUrlsUsable,
    ensureFileUrlsStateReady,
    setSynchedSettingsOnInit,
    recoverLostTabs,
    triggerDiscardOfAllTabs,
    restoreSessionWindow,
    prepareForUpdate,
    getUpdateType,
    unsuspendActiveTabInEachWindow,
    performTabChecks,
    ensureFaviconRepairForSession,
    repairFaviconsNow,
    countTabsWithBrokenSuspendedFavicon,
    FAVICON_REPAIR_ALARM_NAME,
  };
})();
