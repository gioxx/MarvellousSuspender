// @ts-check
import  { gsChrome }              from './gsChrome.js';
import  { gsFavicon }             from './gsFavicon.js';
import  { gsMascot }              from './gsMascot.js';
import  { gsIndexedDb }           from './gsIndexedDb.js';
import  { gsUtils }               from './gsUtils.js';
import  { tgs }                   from './tgs.js';
import  { gsTabSuspendManager }   from './gsTabSuspendManager.js';
import  { gsTabCheckManager }     from './gsTabCheckManager.js';
import  { gsTabDiscardManager }   from './gsTabDiscardManager.js';
import  { gsSession }             from './gsSession.js';

export const health = (() => {

  const PACING  = 100;

  // Both the current and legacy-mascot extension-favicon URLs (see gsMascot). A suspended
  // tab showing either one has the TMS icon, not the real site favicon — true even for a
  // tab left carrying the opposite variant after gsLegacyMascot was toggled.
  const EXTENSION_FAVICON_URLS = gsMascot.resolveBothUrls('img/ic_suspendy_16x16.webp');

  /**
   * @param   { string }      id
   * @returns { HTMLElement }
   * Just return a safe HTML Element, and create a dummy element if there's no match
   */
  function quickElemById(id) {
    return document.getElementById(id) ?? document.createElement('div');
  }

  /**
   * @param {string} name
   */
  function logClear(name) {
    quickElemById(name).innerHTML = '';
  }

  /**
   * @param {string} name
   * @param {string|number} num
   * @param {string} txt
   * @param {string} [status]
   */
  function log(name, num, txt, status = '') {
    const numEl = document.createElement('div');
    numEl.className = 'center';
    numEl.textContent = `${num}`;
    const txtEl = document.createElement('div');
    gsUtils.setLocalisedContent(txtEl, txt);
    const statusEl = document.createElement('div');
    statusEl.textContent = status;
    quickElemById(name).append(numEl, txtEl, statusEl, document.createElement('div'));
  }

  /**
   * @param {string} name
   * @param {string} txt
   */
  function warn(name, txt) {
    // log(name, '&#9888;', txt, status);
    const iconEl = document.createElement('div');
    iconEl.className = 'center';
    iconEl.textContent = '\u26A0';
    const txtEl = document.createElement('div');
    txtEl.className = 'span-3';
    gsUtils.setLocalisedContent(txtEl, txt);
    quickElemById(name).append(iconEl, txtEl);
  }

  function reset() {
    logClear('log');
    logClear('scanResults');
    logClear('actionResults');
    quickElemById('scanSection').style.display = 'block';
    quickElemById('actionSection').style.display = 'none';
    quickElemById('actionProgress').style.display = 'none';
    quickElemById('copySection').style.display = 'none';
  }

  /**
   * @param {string} id
   * @param {number} current
   * @param {number} total
   * The percent "done" should be between 0 and 1
   */
  function showProgress(id, current, total) {
    const bar = document.querySelector(`#${id}.progress .inner`);
    if (bar && bar instanceof HTMLElement) {
      bar.style.width     = `${100 * current / total}%`;
      bar.innerHTML       = `${current} ${current === 1 ? 'tab' : 'tabs'}`;
    }
  }


  /**
   * @callback ActionCallback
   * @param {chrome.tabs.Tab} tab
   * @returns {Promise<void>}
   */

  /**
   * @param { string }  id
   * @param { boolean } [fClear]
   */
  function addProgressBar(id, fClear = false) {
    const actionProgress = document.getElementById('actionProgress');
    if (actionProgress) {
      if (fClear) {
        const labelEl = document.createElement('div');
        gsUtils.setLocalisedContent(labelEl, gsUtils.getMessage('html_health_action_label'));
        actionProgress.replaceChildren(labelEl);
      }
      const progress = document.createElement('div');
      progress.innerHTML  = '<div class="inner"></div>';
      progress.className  = 'option progress';
      progress.id         = id;
      actionProgress.appendChild(progress);
      actionProgress.style.display = 'block';
    }
  }

  /**
   * @param { string } id
   * @param { chrome.tabs.Tab[] } tabs
   * @param { ActionCallback } fnAction
   */
  async function performAction(id, tabs, fnAction) {
    let   count     = 0;
    for (const tab of tabs) {
      count        += 1;
      gsUtils.log(tab.id, '-----');
      gsUtils.log(tab.id, 'URL', tab.url);

      await fnAction(tab);

      showProgress(id, count, tabs.length);
      // if (Math.random() < 0.2) {
      //   await new Promise((resolve) => setTimeout(resolve, PACING));   // Dramatic effect! :)
      // }
    }
  }

  /**
   * @param { chrome.tabs.Tab[] } tabsHosts
   * @param { chrome.tabs.Tab[] } tabsSuspended
   */
  /**
   * Tab Groups repair: re-creates broken grouped tabs in their correct group.
   * Ported from gsSession.recoverChromeDiscardedGroupedTabs (Chrome/Edge path)
   * and gsSession.recoverBraveGroupedTabs (Brave path), preserved here so the
   * logic survives even when the automatic startup recovery is disabled.
   *
   * @param { chrome.tabs.Tab[] } tabsDiscarded  grouped+discarded+suspended tabs (Chrome/Edge)
   * @param { chrome.tabs.Tab[] } tabsNewtab     grouped tabs showing chrome://newtab/ (Brave)
   * @param { Map<number, string> } newtabUrls   suspended URL to restore for each tabsNewtab tab
   */
  async function repairGroupedTabs(tabsDiscarded, tabsNewtab, newtabUrls) {
    logClear('actionResults');
    addProgressBar('repair1', true);

    const total = tabsDiscarded.length + tabsNewtab.length;
    let   done  = 0;

    // Chrome/Edge path: the tab still carries its suspended URL even in discarded state.
    for (const tab of tabsDiscarded) {
      const { windowId, index, pinned, active, groupId, url } = tab;
      const newTab = await gsChrome.tabsCreate({ windowId, index, pinned, active, url });
      if (newTab?.id) {
        try {
          await gsChrome.tabsGroup(newTab.id, windowId, groupId);
        } catch (e) {
          gsUtils.warning('repairGroupedTabs', 'tabsGroup failed (Chrome/Edge):', e?.message);
        }
        await gsChrome.tabsRemove(tab.id);
      }
      showProgress('repair1', ++done, total);
    }

    // Brave path: the tab URL was lost; restore the one scan() matched in saved sessions.
    for (const brokenTab of tabsNewtab) {
      const { windowId, index, pinned, active, groupId } = brokenTab;
      const newTab = await gsChrome.tabsCreate({ windowId, index, pinned, active, url: newtabUrls.get(brokenTab.id) });
      if (newTab?.id) {
        try {
          await gsChrome.tabsGroup(newTab.id, windowId, groupId);
        } catch (e) {
          gsUtils.warning('repairGroupedTabs', 'tabsGroup failed (Brave):', e?.message);
        }
        await gsChrome.tabsRemove(brokenTab.id);
      }
      showProgress('repair1', ++done, total);
    }

    log('actionResults', '', gsUtils.getMessage('html_health_after_repair'));
  }

  async function restoreTabs(tabsHosts, tabsSuspended) {
    gsUtils.log('', 'restoreTabs');

    addProgressBar('restore1', true);
    addProgressBar('restore2');
    addProgressBar('restore3');
    logClear('actionResults');

    // Nobody asked to suspend the tabs opened below, so one the user switches to stays open
    // (#628). Their suspension is at force level 1, which neither the active-tab check nor
    // the service worker's own cancel on focus applies to.
    const visited     = new Set();
    const onActivated = ({ tabId }) => {
      if (!tabsHosts.some((tab) => tab.id === tabId)) return;
      visited.add(tabId);
      gsTabSuspendManager.unqueueTabForSuspension({ id: tabId });
    };
    // Going to another window activates no tab: the one shown there was active already.
    const onWindowFocused = async (windowId) => {
      if (windowId === chrome.windows.WINDOW_ID_NONE) return;
      const [tab] = await gsChrome.tabsQuery({ active: true, windowId });
      if (tab?.id) onActivated({ tabId: tab.id });
    };
    chrome.tabs.onActivated.addListener(onActivated);
    chrome.windows.onFocusChanged.addListener(onWindowFocused);

    const reloadQueue   = [];
    await performAction('restore1', tabsHosts, async (tab) => {
      await tgs.unsuspendTab(tab);

      // Ugh - Chrome is caching the old/blank favicon here, so we'll need try try a bit harder...
      // unsuspendTab simply replaces the tab.url with the main site -- this appears to be a cached load
      // Triggering a tab reload appears to pull in the favicon...
      // This 1 second delay could probably be replaced by a tab state listener, but for now keeping it simple
      reloadQueue.push(new Promise((resolve) => setTimeout(async () => {
        if (tab.id && !visited.has(tab.id)) {
          try {
            await gsChrome.tabsReload(tab.id);
          }
          catch (error) {
            gsUtils.log(tab.id, 'restoreTabs', 'Reload failed', error);
          }
        }
        resolve(0);
      }, 2000)));
    });
    await Promise.all(reloadQueue);

    const suspendQueue  = [];
    await performAction('restore2', tabsHosts, async (tab) => {
      suspendQueue.push(new Promise((resolve) => setTimeout(async () => {
        if (!visited.has(tab.id)) {
          await gsTabSuspendManager.queueTabForSuspensionAsPromise(tab, 1, { waitForLoad: true })
            .catch((error) => gsUtils.log(tab.id, 'restoreTabs', 'Suspension cancelled', error));
        }
        resolve(0);
      }, 3000)));
    });
    await Promise.all(suspendQueue);
    chrome.tabs.onActivated.removeListener(onActivated);
    chrome.windows.onFocusChanged.removeListener(onWindowFocused);


    await performAction('restore3', tabsSuspended, async (tab) => {
      // Not the tabs opened above. Their suspension ends when the way back to the suspended
      // page starts, not when they get there: a reload now would hit the original page and
      // leave them unsuspended (#598). The page they are going to is a new one anyway.
      if (tabsHosts.includes(tab)) return;
      const liveTab = await gsChrome.tabsGet(tab.id);
      if (!liveTab || liveTab.url !== tab.url) {
        gsUtils.log(tab.id, 'restoreTabs', 'Skipping a tab that is gone or no longer suspended');
        return;
      }
      await gsUtils.resuspendSuspendedTab(liveTab);
      await new Promise((resolve) => setTimeout(resolve, 10));  // Give the browser some time to process the tabs
    });

    log('actionResults', '', gsUtils.getMessage('html_health_after_restore'));

  }

  /**
   * @param { chrome.tabs.Tab[] } tabs
   */
  async function reloadTabs(tabs) {
    logClear('actionResults');
    addProgressBar('reload1', true);
    await performAction('reload1', tabs, async (tab) => {
      await gsUtils.resuspendSuspendedTab(tab);
    });
    log('actionResults', '', gsUtils.getMessage('html_health_after_reload'));
  }


  /**
   * @param { chrome.tabs.Tab } tab
   * @param { Record<string, chrome.tabs.Tab[]> } tabTypes
   * @param { Set<string> } tabHosts
   */
  async function scanTab(tab, tabTypes, tabHosts) {
    if (tab.url) {

      if (gsUtils.isSuspendedTab(tab)) {
        gsUtils.log(tab.id, '-----');
        gsUtils.log(tab.id, 'URL', tab.url);
        gsUtils.log(tab.id, 'FAV', tab.favIconUrl);
        // gsUtils.log(tab.id, 'TAB', tab);

        tabTypes.tabSuspended.push(tab);
        // gsUtils.log(tab.id, 'Suspended');

        if (tab.favIconUrl) {
          const faviconMeta = await gsFavicon.buildFaviconMeta(tab.favIconUrl);
          const isExtension = EXTENSION_FAVICON_URLS.includes(tab.favIconUrl);
          const isValid     = await gsFavicon.isFaviconMetaValid(faviconMeta);

          if (isExtension) {
            gsUtils.log(tab.id, 'Extension FavIcon');
            tabTypes.favExtension.push(tab);
          }
          else if (!isValid) {
            gsUtils.log(tab.id, 'Chrome Default FavIcon');
            tabTypes.favDefault.push(tab);

            const originalUrl = gsUtils.getNewURL(gsUtils.getOriginalUrl(tab.url));
            if (originalUrl?.hostname && !tabHosts.has(originalUrl.hostname)) {
              tabHosts.add(originalUrl.hostname);
              tabTypes.favHosts.push(tab);
            }
          }
        }
        else {
          gsUtils.log(tab.id, 'No FavIcon');
          tabTypes.favEmpty.push(tab);
        }

      }

      else if (gsUtils.isSpecialTab(tab)) {
        // Do nothing for special tabs, which include all extension tabs including our own
        tabTypes.tabSpecial.push(tab);
      }
      else if (gsUtils.isNormalTab(tab)) {
        // Do nothing for regular tabs
        tabTypes.tabNormal.push(tab);
      }

      if (tab.discarded) {
        gsUtils.log(tab.id, 'Discarded');
        tabTypes.tabDiscarded.push(tab);
      }
      if (tab.frozen) {
        gsUtils.log(tab.id, 'Frozen');
        tabTypes.tabFrozen.push(tab);
      }

      // Tab Groups bug detection (Chrome/Edge and Brave paths).
      if (tab.groupId && tab.groupId > 0) {
        if (gsUtils.isBrokenGroupedDiscardedTab(tab)) {
          tabTypes.tabGroupsDiscarded.push(tab);
        } else if (tab.url === 'chrome://newtab/') {
          tabTypes.tabGroupsNewtab.push(tab);
        }
      }

      // if (Math.random() < 0.2) {
      //   await new Promise((resolve) => setTimeout(resolve, PACING));   // Dramatic effect! :)
      // }

    }
  }

  async function scan() {

    const logName   = 'scanResults';
    const tabHosts  = new Set();
    const tabTypes  = {
      favExtension      : [],
      favEmpty          : [],
      favDefault        : [],
      favHosts          : [],
      '---'             : [],
      tabSuspended      : [],
      '----'            : [],
      tabDiscarded      : [],
      tabFrozen         : [],
      tabNormal         : [],
      tabSpecial        : [],
      '-----'           : [],
      tabGroupsDiscarded: [],  // grouped + discarded + suspended (Chrome/Edge Tab Groups bug)
      tabGroupsNewtab   : [],  // grouped + chrome://newtab/ (Brave Tab Groups bug)
    };

    reset();

    const tabs    = await gsChrome.tabsQuery();
    // log(tabs.length, 'tabs');

    let   count     = 0;
    for (const tab of tabs) {
      count  += 1;
      await scanTab(tab, tabTypes, tabHosts);
      showProgress('scanProgress', count, tabs.length);
    }

    // A grouped New Tab page is only the Brave bug when a saved session had a suspended tab
    // at its position, in the same group; otherwise it is a real New Tab page with nothing
    // to restore (#551, #565).
    let newtabUrls = new Map();
    if (tabTypes.tabGroupsNewtab.length) {
      const currentWindowIds = [...new Set(tabs.map(t => t.windowId))].sort((a, b) => a - b);
      const sessions         = await gsIndexedDb.fetchCurrentSessions();
      const currentSessionId = await gsSession.getSessionId();
      const currentGroups    = await gsChrome.tabGroupsMap();
      newtabUrls = gsUtils.findSavedSuspendedUrls(tabTypes.tabGroupsNewtab, currentWindowIds, sessions, currentSessionId, currentGroups);
      tabTypes.tabGroupsNewtab = tabTypes.tabGroupsNewtab.filter(t => newtabUrls.has(t.id));
    }

    const db      = await gsIndexedDb.getDb();
    const dbSize  = await db.count(gsIndexedDb.DB_FAVICON_META);
    // const results = await db.query(gsIndexedDb.DB_FAVICON_META, 'url').all().execute();

    const brokenGrouped = tabTypes.tabGroupsDiscarded.length + tabTypes.tabGroupsNewtab.length;

    log(logName, tabTypes.tabSuspended.length,  gsUtils.getMessage('html_health_num_tms_tabs'));
    log(logName, dbSize,                        `\u2002\u00BB ${gsUtils.getMessage('html_health_num_tms_cache')}`);
    log(logName, tabTypes.favEmpty.length,      `\u2002\u00BB ${gsUtils.getMessage('html_health_num_tabs_empty')}`,      tabTypes.favEmpty.length ? '' : '✓');
    log(logName, tabTypes.favExtension.length,  `\u2002\u00BB ${gsUtils.getMessage('html_health_num_tabs_extension')}`,  tabTypes.favExtension.length ? '' : '✓');
    log(logName, tabTypes.favDefault.length,    `\u2002\u00BB ${gsUtils.getMessage('html_health_num_tabs_default')}`,    tabTypes.favDefault.length ? '' : '✓');
    if (tabTypes.favDefault.length) {
      log(logName, tabTypes.favHosts.length,    `\u2002\u00BB ${gsUtils.getMessage('html_health_num_hostnames')}`);
    }
    log(logName, brokenGrouped, `\u2002\u00BB ${gsUtils.getMessage('html_health_num_grouped_broken')}`, brokenGrouped ? '' : '✓');
    // if (dbSize < tabTypes.favHosts.length) {
    //   warn(logName, `${gsUtils.getMessage('html_health_small_cache')}`);
    // }

    if (brokenGrouped) {
      quickElemById('actionSection').style.display = 'block';
      gsUtils.setLocalisedContent(quickElemById('actionIntro'), gsUtils.getMessage('html_health_repair_intro'));
      const button  = quickElemById('actionButton');
      gsUtils.setLocalisedContent(button, gsUtils.getMessage('html_health_repair_button', `${brokenGrouped}`));
      button.onclick = async (event) => {
        event.preventDefault();
        await repairGroupedTabs(tabTypes.tabGroupsDiscarded, tabTypes.tabGroupsNewtab, newtabUrls);
        return false;
      };
    }
    else if (tabTypes.favEmpty.length) {
      quickElemById('actionSection').style.display = 'block';
      gsUtils.setLocalisedContent(quickElemById('actionIntro'), gsUtils.getMessage('html_health_reload_intro'));
      const button  = quickElemById('actionButton');
      gsUtils.setLocalisedContent(button, gsUtils.getMessage('html_health_reload_button', `${tabTypes.favEmpty.length}`));
      button.onclick = async (event) => {
        event.preventDefault();
        // button.classList.add('btnDisabled');
        // button.onclick = () => false;
        await reloadTabs(tabTypes.favEmpty);
        return false;
      };
    }
    else if (tabTypes.favHosts.length) {
      quickElemById('actionSection').style.display = 'block';
      gsUtils.setLocalisedContent(quickElemById('actionIntro'), gsUtils.getMessage('html_health_restore_intro'));
      const button  = quickElemById('actionButton');
      gsUtils.setLocalisedContent(button, gsUtils.getMessage('html_health_restore_button', `${tabTypes.favHosts.length}`));
      button.onclick = async (event) => {
        event.preventDefault();
        await restoreTabs(tabTypes.favHosts, tabTypes.favDefault);
        return false;
      };
    }
    else {
      quickElemById('actionSection').style.display = 'block';
      gsUtils.setLocalisedContent(quickElemById('actionIntro'), gsUtils.getMessage('html_health_all_good'));
      const button  = quickElemById('actionButton');
      button.style.display = 'none';
    }

    const stats = {};
    Object.keys(tabTypes).forEach((key) => {
      stats[key] = tabTypes[key].length;
    });
    // log('log', 'Stats', `<pre>${JSON.stringify([stats, Array.from(tabHosts.values())], undefined, 2)}</pre>`);

    const copyButton  = document.getElementById('copyButton');
    const copySection = document.getElementById('copySection');
    const scanResults = document.getElementById('scanResults');
    if (copyButton && copySection && scanResults) {
      copyButton.onclick  = async (event) => {
        event.preventDefault();
        await navigator.clipboard.writeText(`
          ${chrome.runtime.getManifest().version}
          ${scanResults.innerText}
          ${JSON.stringify(stats, undefined, 2)}
        `.replace(/^\s+/img, ''));
        copyButton.innerHTML = '&nbsp;';
        await new Promise((resolve) => setTimeout(resolve, 100));
        copyButton.innerHTML = 'Done!';
        return false;
      };
      copySection.style.display = 'block';
    }

  }


  gsUtils.documentReadyAndLocalisedAsPromised(window).then(async () => {

    await gsTabSuspendManager.initAsPromised();
    await gsTabCheckManager.initAsPromised();
    // A suspension queued from this page runs here, and with "discard in place of suspend"
    // on it hands the tab to this page's discard queue (#613).
    await gsTabDiscardManager.initAsPromised();

    // hide incompatible sidebar items if in incognito mode
    if (chrome.extension.inIncognitoContext) {
      Array.prototype.forEach.call(
        document.getElementsByClassName('noIncognito'),
        (el) => {
          el.style.display = 'none';
        },
      );
    }

    const scanButton  = document.getElementById('scanButton');
    if (scanButton) {
      scanButton.onclick  = async (event) => {
        event.preventDefault();
        await scan();
        return false;
      };
    }

    const backToTopBtn = document.getElementById('backToTop');
    window.addEventListener('scroll', () => {
      backToTopBtn.classList.toggle('visible', window.scrollY > 200);
    }, { passive: true });
    backToTopBtn.addEventListener('click', () => {
      window.scrollTo({ top: 0, behavior: 'smooth' });
    });

  });

  return {
    restoreTabs,
  };
})();
