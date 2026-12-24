import  { gsChrome }              from './gsChrome.js';
import  { gsIndexedDb }           from './gsIndexedDb.js';
import  { gsSession }             from './gsSession.js';
import  { gsStorage }             from './gsStorage.js';
import  { gsUtils }               from './gsUtils.js';
import  { historyItems }          from './historyItems.js';
import  { historyUtils }          from './historyUtils.js';

(() => {
  'use strict';

  const knownExtensions = {
    'klbibkeccnjlkjkiokjodocebajanakg'  : 'The Great Suspender',
    'ahkbmjhfoplmfkpncgoedjgkajkehcgo'  : 'The Great Suspender (notrack)',
    'plpkmjcnhhnpkblimgenmdhghfgghdpp'  : 'The Great-<span class="italic">er</span> Tab Discarder',
  };
  knownExtensions[chrome.runtime.id]    = 'The Marvellous Suspender ( this extension! )';

  async function reloadTabs(sessionId, windowId, openTabsAsSuspended) {
    const session = await gsIndexedDb.fetchSessionBySessionId(sessionId);
    if (!session || !session.windows) {
      return;
    }

    gsUtils.removeInternalUrlsFromSession(session);

    //if loading a specific window
    let sessionWindows = [];
    if (windowId) {
      sessionWindows.push(gsUtils.getWindowFromSession(windowId, session));
      //else load all windows from session
    } else {
      sessionWindows = session.windows;
    }

    for (let sessionWindow of sessionWindows) {
      const suspendMode = openTabsAsSuspended ? 1 : 2;
      await gsSession.restoreSessionWindow(sessionWindow, null, session.tabGroups, suspendMode);
    }
  }

  function deleteSession(sessionId) {
    var result = window.confirm(
      gsUtils.getMessage('js_history_confirm_delete'),
    );
    if (result) {
      gsIndexedDb.removeSessionFromHistory(sessionId).then(function() {
        window.location.reload();
      });
    }
  }

  function removeTab(sessionId, windowId, tabId) {
    gsIndexedDb
      .removeTabFromSessionHistory(sessionId, windowId, tabId)
      .then((session) => {
        // no session left means that was its last tab
        if (!session) {
          window.location.reload();
          return;
        }
        // Redrawn like a focus, not edited in place: a redraw already under way holds
        // what it read before the deletion, and runs once more after it (#580).
        return render();
      });
  }

  async function toggleSession(element, sessionId) {
    var sessionContentsEl = element.getElementsByClassName(
      'sessionContents',
    )[0];
    var sessionIcon = element.getElementsByClassName('sessionIcon')[0];
    const isExpanded = sessionIcon.getAttribute('data-icon') === 'square-minus';
    const nextIcon = isExpanded ? 'square-plus' : 'square-minus';
    sessionIcon.setAttribute('data-icon', nextIcon);
    sessionIcon.querySelector('use').setAttribute('href', `img/icons.svg#${nextIcon}`);

    //if toggled on already, then toggle off
    if (sessionContentsEl.childElementCount > 0) {
      sessionContentsEl.innerHTML = '';
      return;
    }

    return gsIndexedDb
      .fetchSessionBySessionId(sessionId)
      .then(async function(curSession) {
        if (!curSession || !curSession.windows) {
          return;
        }
        gsUtils.removeInternalUrlsFromSession(curSession);

        const tabGroupsMap = await gsChrome.tabGroupsMap(curSession.tabGroups);

        for (const [i, curWindow] of curSession.windows.entries()) {
          curWindow.sessionId = curSession.sessionId;
          sessionContentsEl.appendChild(
            await createWindowElement(curSession, curWindow, i),
          );

          const tabPromises     = [];
          for (const curTab of curWindow.tabs) {
            curTab.windowId     = curWindow.id;
            curTab.sessionId    = curSession.sessionId;
            curTab.title        = gsUtils.getCleanTabTitle(curTab);
            curTab.group        = tabGroupsMap[curTab.groupId] || {};
            curTab.isSuspended  = gsUtils.isSuspendedTab(curTab);

            if (curTab.isSuspended) {
              curTab.url = gsUtils.getOriginalUrl(curTab.url);
            }
            tabPromises.push(createTabElement(curSession, curWindow, curTab));
          }
          const tabEls = await Promise.all(tabPromises);
          for (const tabEl of tabEls) {
            sessionContentsEl.appendChild(tabEl);
          }
        }
        markOpenedRow(sessionContentsEl);
      });
  }

  // The view a redraw puts back (#580): the expanded sessions, the row or session at the
  // top of the viewport, and the row last opened, highlighted. For the life of the page.
  let openedRowKey = null;

  function rowKeyOf(tabEl) {
    const sessionId = tabEl.closest('.sessionContainer')?.dataset.sessionId;
    return historyItems.tabRowKey(sessionId, tabEl.dataset.windowId, tabEl.dataset.tabid);
  }

  function markOpenedRow(root) {
    for (const tabEl of root.querySelectorAll('.tabContainer')) {
      const opened = openedRowKey !== null && rowKeyOf(tabEl) === openedRowKey;
      tabEl.classList.toggle('lastOpened', opened);
      const link = tabEl.querySelector('a.historyLink');
      if (opened) link?.setAttribute('aria-current', 'true');
      else link?.removeAttribute('aria-current');
    }
  }

  function onRowOpened(event) {
    if (event.type === 'auxclick' && event.button !== 1) return;
    const tabEl = event.target.closest?.('a.historyLink')?.closest('.tabContainer');
    if (!tabEl) return;
    openedRowKey = rowKeyOf(tabEl);
    markOpenedRow(document);
  }
  document.addEventListener('click', onRowOpened);
  document.addEventListener('auxclick', onRowOpened);

  // By the icon, which a click turns at once, so a session whose rows are still loading
  // counts as expanded and one just collapsed does not.
  function isExpanded(sessionEl) {
    return sessionEl.querySelector('.sessionIcon')?.getAttribute('data-icon') === 'square-minus';
  }

  function expandedSessionIds() {
    return new Set([...document.querySelectorAll('.sessionContainer')]
      .filter(isExpanded)
      .map((sessionEl) => sessionEl.dataset.sessionId));
  }

  const ANCHORS = '.sessionContainer > .sessionLink, .tabContainer';

  function anchorKeyOf(el) {
    return el.classList.contains('tabContainer')
      ? `row:${rowKeyOf(el)}`
      : `session:${el.closest('.sessionContainer').dataset.sessionId}`;
  }

  function captureScrollAnchor() {
    const boxes = [...document.querySelectorAll(ANCHORS)].map((el) => {
      const { top, bottom } = el.getBoundingClientRect();
      return { key: anchorKeyOf(el), top, bottom };
    });
    return { anchor: historyItems.pickScrollAnchor(boxes), scrollY: window.scrollY };
  }

  function restoreScrollAnchor({ anchor, scrollY }) {
    const anchorEl = anchor && [...document.querySelectorAll(ANCHORS)].find((el) => anchorKeyOf(el) === anchor.key);
    let top = scrollY; // gone with its session or tab: the old position, as far as the page allows
    if (anchorEl) {
      const anchorTop = anchorEl.getBoundingClientRect().top; // lays the new lists out first
      top = historyItems.anchoredScrollTop(window.scrollY, anchorTop, anchor.offset);
    }
    // Already there: scrolling to the same place would still stop a smooth scroll under
    // way, such as the one of "Back to top" when its click also brought the focus.
    if (Math.abs(top - window.scrollY) < 1) return;
    window.scrollTo({ top, behavior: 'instant' });
  }

  function addClickListenerToElement(element, func) {
    if (element) {
      element.onclick = () => {
        func();
        return false;
      };
    }
  }

  async function createSessionElement(session) {
    var sessionEl = await historyItems.createSessionHtml(session, true);

    addClickListenerToElement(
      sessionEl.getElementsByClassName('sessionIcon')[0],
      function() {
        toggleSession(sessionEl, session.sessionId); //async. unhandled promise
      },
    );
    addClickListenerToElement(
      sessionEl.getElementsByClassName('sessionLink')[0],
      function() {
        toggleSession(sessionEl, session.sessionId); //async. unhandled promise
      },
    );
    addClickListenerToElement(
      sessionEl.getElementsByClassName('exportLink')[0],
      function() {
        historyUtils.exportSessionWithId(null, session.sessionId);
      },
    );
    addClickListenerToElement(
      sessionEl.getElementsByClassName('resuspendLink')[0],
      function() {
        reloadTabs(session.sessionId, null, true); // async
      },
    );
    addClickListenerToElement(
      sessionEl.getElementsByClassName('reloadLink')[0],
      function() {
        reloadTabs(session.sessionId, null, false); // async
      },
    );
    addClickListenerToElement(
      sessionEl.getElementsByClassName('saveLink')[0],
      function() {
        historyUtils.saveSession(session.sessionId, null);
      },
    );
    addClickListenerToElement(
      sessionEl.getElementsByClassName('deleteLink')[0],
      function() {
        deleteSession(session.sessionId);
      },
    );
    return sessionEl;
  }

  async function createWindowElement(session, window, index) {
    var allowReload = session.sessionId !== (await gsSession.getSessionId());
    var windowEl = historyItems.createWindowHtml(index, allowReload);

    addClickListenerToElement(
      windowEl.getElementsByClassName('resuspendLink')[0],
      function() {
        reloadTabs(session.sessionId, window.id, true); // async
      },
    );
    addClickListenerToElement(
      windowEl.getElementsByClassName('reloadLink')[0],
      function() {
        reloadTabs(session.sessionId, window.id, false); // async
      },
    );
    addClickListenerToElement(
      windowEl.getElementsByClassName('exportLink' + index)[0],
      function() {
        historyUtils.exportSessionWithId(window.id, session.sessionId);
      },
    );
    addClickListenerToElement(
      windowEl.getElementsByClassName('saveLink' + index)[0],
      function() {
        historyUtils.saveSession(session.sessionId, window.id);
      },
    );
    return windowEl;
  }

  async function createTabElement(session, window, tab) {
    var allowDelete = session.sessionId !== (await gsSession.getSessionId());
    var tabEl = await historyItems.createTabHtml(tab, allowDelete);

    addClickListenerToElement(
      tabEl.getElementsByClassName('removeLink')[0],
      function() {
        removeTab(session.sessionId, window.id, tab.id);
      },
    );
    return tabEl;
  }

  const EXPAND_WAIT_MS = 5000;

  // One redraw at a time: the focus that comes with a tab switch, a dialog closing or the
  // page load could start a second one halfway through the first (#580).
  const render = historyItems.singleFlight(renderPage);

  async function renderPage() {

    await gsSession.updateCurrentSession();

    let currentDiv = document.getElementById('currentSessions'),
      sessionsDiv = document.getElementById('recoverySessions'),
      historyDiv = document.getElementById('historySessions'),
      importSessionEl = document.getElementById('importSession'),
      importSessionActionEl = document.getElementById('importSessionAction'),
      firstSession = true;

    // Built off the page and swapped in at once (#580): emptying the lists first collapsed
    // the page, which sent the scroll back to the top.
    const currentEls = [], sessionsEls = [], historyEls = [];

    const currentSessions = await gsIndexedDb.fetchCurrentSessions();
    for (const session of currentSessions) {
      gsUtils.removeInternalUrlsFromSession(session);
      const sessionEl = await createSessionElement(session);
      if (firstSession) {
        currentEls.push(sessionEl);
        firstSession = false;
      } else {
        sessionsEls.push(sessionEl);
      }
    };

    const savedSessions = await gsIndexedDb.fetchSavedSessions();
    for (const session of savedSessions) {
      gsUtils.removeInternalUrlsFromSession(session);
      const sessionEl = await createSessionElement(session);
      historyEls.push(sessionEl);
    };

    // Expand again what the page shows expanded. A session that is gone is not in the new
    // lists; one that fails to expand is still listed. The user can expand or collapse a
    // session on the page still shown while this waits, so it looks again until the two
    // agree, a few rounds at most.
    const newEls = [...currentEls, ...sessionsEls, ...historyEls];
    for (let round = 0; round < 3; round++) {
      const expanded = expandedSessionIds();
      const toToggle = newEls.filter((sessionEl) => expanded.has(sessionEl.dataset.sessionId) !== isExpanded(sessionEl));
      if (!toToggle.length) break;
      const expansions = Promise.allSettled(toToggle.map((sessionEl) => toggleSession(sessionEl, sessionEl.dataset.sessionId)));
      // Not waited for past a limit: one that never settles would stop every later redraw.
      // Its rows are added whenever they are ready.
      const results = await Promise.race([expansions, new Promise((resolve) => setTimeout(resolve, EXPAND_WAIT_MS))]);
      if (!results) break;
      for (const { status, reason } of results) {
        if (status === 'rejected') gsUtils.warning('history', 'could not expand a session again', reason);
      }
    }

    const view = captureScrollAnchor();
    currentDiv.replaceChildren(...currentEls);
    sessionsDiv.replaceChildren(...sessionsEls);
    historyDiv.replaceChildren(...historyEls);
    restoreScrollAnchor(view);
    // a row opened while this ran was marked on the page it replaced
    markOpenedRow(document);

    importSessionActionEl.addEventListener( 'change', historyUtils.importSession, false );
    importSessionEl.onclick = function() {
      importSessionActionEl.click();
    };

    var migrateTabsEl = document.getElementById('migrateTabs');
    migrateTabsEl.onclick = function() {
      var migrateTabsFromIdEl = document.getElementById('migrateFromId');
      historyUtils.migrateTabs(migrateTabsFromIdEl.value);
    };

    //hide incompatible sidebar items if in incognito mode
    if (chrome.extension.inIncognitoContext) {
      Array.prototype.forEach.call(
        document.getElementsByClassName('noIncognito'),
        function(el) {
          el.style.display = 'none';
        },
      );
    }

    const tabs = await chrome.tabs.query({});
    const foundExts = {};
    for (const tab of tabs) {
      // console.log('tabs query', tab.url);
      if (!tab.url) continue; // a tab still opening has no url yet
      const url = new URL(tab.url);
      if (url.protocol.match(/extension:$/i)
        && url.pathname.match(/\/(suspend(ed)?|park).html$/i)
        && url.host.toLowerCase() !== chrome.runtime.id
      ) {
        foundExts[url.host] ??= { name: knownExtensions[url.host] ?? url.host, count: 0 };
        foundExts[url.host].count += 1;
        // generateTabInfo(tab, url);
      }
    }
    const foundSorted       = Object.entries(foundExts).sort(([key1, val1], [key2, val2]) => val2 - val1);
    if (foundSorted.length) {
      const [key, val]      = foundSorted[0];
      const migrateIdEl     = document.getElementById('migrateFromId');
      const migrateNameEl   = document.getElementById('migrateFromName');
      const messageEl       = document.getElementById('migrateMessage');
      if (migrateIdEl && migrateNameEl && messageEl) {
        messageEl.innerHTML = '';
        if (key && val) {
          migrateIdEl.value   = key;
          migrateNameEl.textContent = `${val.name}: ${val.count} tabs`;
        }
      }
    }

  }

  // Recent sessions to keep (#587). The field shows, and saves, the bounded value that
  // trimDbItems() will use, so an out-of-range entry is corrected in place. An entry that
  // is not a whole number (empty, 7.5) puts the stored value back instead of saving the
  // default, which could delete recent sessions at the next start.
  async function initRecentSessionsMax() {
    const element = document.getElementById('recentSessionsMax');
    if (!element) return;
    element.value = String(await gsStorage.getRecentSessionsMax());

    let savedTimer;
    element.addEventListener('change', async () => {
      if (!/^-?\d+$/.test(element.value.trim())) {
        element.value = String(await gsStorage.getRecentSessionsMax());
        return;
      }
      const newValue = gsStorage.normalizeRecentSessionsMax(element.value);
      element.value = String(newValue);
      if (newValue !== await gsStorage.getRecentSessionsMax()) {
        await gsStorage.setOptionAndSync(gsStorage.RECENT_SESSIONS_MAX, newValue);
      }
      const feedback = element.closest('.formRow')?.querySelector('.optionSavedFeedback');
      if (feedback) {
        feedback.textContent = gsUtils.getMessage('js_backup_option_saved');
        feedback.classList.add('visible');
        clearTimeout(savedTimer);
        savedTimer = setTimeout(() => feedback.classList.remove('visible'), 2000);
      }
    });
  }

  gsUtils.documentReadyAndLocalisedAsPromised(window).then(async () => {

    window.onfocus = () => {
      render();
    };

    render();
    initRecentSessionsMax();

    // Back-to-top button
    const backToTopBtn = document.getElementById('backToTop');
    window.addEventListener('scroll', () => {
      backToTopBtn.classList.toggle('visible', window.scrollY > 200);
    }, { passive: true });
    backToTopBtn.addEventListener('click', () => {
      window.scrollTo({ top: 0, behavior: 'smooth' });
    });

    // Active section tracking for in-page nav
    const navSections = Array.from(document.querySelectorAll('.sub-section[id]'));
    const navLinks    = Array.from(document.querySelectorAll('.pageInlineNav a[href^="#"]'));
    let navClickLock  = null;
    navLinks.forEach(link => {
      link.addEventListener('click', () => {
        clearTimeout(navClickLock);
        navLinks.forEach(l => l.classList.remove('active'));
        link.classList.add('active');
        navClickLock = setTimeout(() => { navClickLock = null; }, 1000);
      });
    });
    function updateActiveNavLink() {
      if (navClickLock) return;
      const scrollPos = window.scrollY + 120;
      let activeId    = navSections[0]?.id;
      for (const section of navSections) {
        if (section.offsetTop <= scrollPos) activeId = section.id;
      }
      navLinks.forEach(link => link.classList.toggle('active', link.getAttribute('href') === `#${activeId}`));
    }
    window.addEventListener('scroll', updateActiveNavLink, { passive: true });
    updateActiveNavLink();

  });

})();
