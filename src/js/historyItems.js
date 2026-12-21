// @ts-check
import  { gsFavicon }             from './gsFavicon.js';
import  { gsSession }             from './gsSession.js';
import  { gsUtils }               from './gsUtils.js';

export const historyItems = (() => {

  async function createSessionHtml(session, showLinks) {
    session.windows = session.windows || [];

    const sessionType = session.sessionId === (await gsSession.getSessionId()) ? 'current' : session.name ? 'saved' : 'recent';
    const winCnt = session.windows.length;
    const tabCnt = session.windows.reduce(function(a, b) { return a + b.tabs.length; }, 0);

    let winText   = winCnt > 1 ? 'js_history_windows' : 'js_history_window';
    winText       = gsUtils.getMessage(winText).toLowerCase();
    let tabText   = tabCnt > 1 ? 'js_history_tabs' : 'js_history_tab';
    tabText       = gsUtils.getMessage(tabText).toLowerCase();

    const sessionIcon   = createSvgIcon('square-plus', 'sessionIcon icon');
    const sessionDiv    = createEl('div',   { class: 'sessionContents' });
    const sessionTitle  = createEl('span',  { class: 'sessionLink' });

    const sessionSave   = createEl('a',     { class: 'groupLink saveLink',      href: '#', }, gsUtils.getMessage('js_history_save'));
    const sessionDelete = createEl('a',     { class: 'groupLink deleteLink',    href: '#', }, gsUtils.getMessage('js_history_delete'));
    const windowSuspend = createEl('a',     { class: 'groupLink resuspendLink', href: '#', }, gsUtils.getMessage('js_history_resuspend'));
    const windowReload  = createEl('a',     { class: 'groupLink reloadLink',    href: '#', }, gsUtils.getMessage('js_history_reload'));
    const sessionExport = createEl('a',     { class: 'groupLink exportLink',    href: '#', }, gsUtils.getMessage('js_history_export'));
    const sessionDIV    = createEl('div',   { class: 'sessionContainer', 'data-session-id': session.sessionId });

    const sessionName = (sessionType === 'saved') ? session.name : gsUtils.getHumanDate(session.date);
    const sessionCounts = document.createElement('small');
    sessionCounts.textContent = `(${winCnt} ${winText}, ${tabCnt} ${tabText})`;
    sessionTitle.append(`${sessionName} \u00A0 `, sessionCounts);

    sessionDIV.appendChild(sessionIcon);
    sessionDIV.appendChild(sessionTitle);
    if (showLinks && sessionType !== 'current') {
      sessionDIV.appendChild(windowSuspend);
      sessionDIV.appendChild(windowReload);
    }
    if (showLinks) {
      sessionDIV.appendChild(sessionExport);
    }
    if (showLinks && sessionType !== 'saved') {
      sessionDIV.appendChild(sessionSave);
    }
    if (showLinks && sessionType !== 'current') {
      sessionDIV.appendChild(sessionDelete);
    }

    sessionDIV.appendChild(sessionDiv);

    return sessionDIV;
  }

  function createWindowHtml(index, showLinks) {
    let groupHeading, windowContainer, groupUnsuspendCurrent, groupUnsuspendNew;

    groupHeading = createEl('div', { class: 'windowContainer', id: 'main-div-' + index });

    var windowString = gsUtils.getMessage('js_history_window');
    windowContainer = createEl( 'span', {}, windowString + ' ' + (index + 1) + ':\u00A0');

    windowContainer.appendChild(createEl('a', { class: 'groupLink exportLink' + index,  href: '#' }, gsUtils.getMessage('js_history_export')));
    windowContainer.appendChild(createEl('a', { class: 'groupLink saveLink' + index,    href: '#' }, gsUtils.getMessage('js_history_save')));
    groupUnsuspendCurrent = createEl('a',     { class: 'groupLink resuspendLink ',      href: '#main-div-' + index }, gsUtils.getMessage('js_history_resuspend'));
    groupUnsuspendNew = createEl('a',         { class: 'groupLink reloadLink',          href: '#main-div-' + index }, gsUtils.getMessage('js_history_reload'));

    groupHeading.appendChild(windowContainer);
    if (showLinks) {
      groupHeading.appendChild(groupUnsuspendCurrent);
      groupHeading.appendChild(groupUnsuspendNew);
    }

    return groupHeading;
  }

  async function createTabHtml(tab, showLinks) {
    let linksSpan;

    if (tab.sessionId) {
      linksSpan = createEl('div', { class: 'tabContainer', 'data-tabId': tab.id || tab.url, 'data-window-id': tab.windowId, 'data-url': tab.url });
    }
    else {
      linksSpan = createEl('div', { class: 'tabContainer', 'data-url': tab.url });
    }

    const listHover = createEl( 'span', { class: 'itemHover removeLink' }, '\u274C\uFE0E');

    const faviconMeta = await gsFavicon.getFaviconMeta(tab, true);
    const favIconUrl = faviconMeta.normalisedDataUrl;
    const listImg = createEl('img', { src: favIconUrl, height: '16px', width: '16px' });
    const listLink = createEl('a', { class: 'historyLink', href: tab.url, target: '_blank' }, tab.title && tab.title.length > 1 ? tab.title : tab.url);

    if (showLinks) {
      linksSpan.appendChild(listHover);
    }

    if (tab.group?.title) {
      const group     = createEl('span',  { class: `group chrome ${tab.group.color}` }, tab.group.title);
      linksSpan.appendChild(group);
    }

    linksSpan.appendChild(listImg);

    if (tab.isSuspended) {
      const suspended = createEl('span', {  });
      suspended.innerHTML = '&nbsp;&#x1F4A4;&#XFE0E;';
      linksSpan.appendChild(suspended);
    }

    linksSpan.appendChild(listLink);

    return linksSpan;
  }

  // The view the Session Manager puts back after a redraw (#580). Pure, so tested alone.

  /** The key of a tab row: tab ids repeat across the windows of an imported session. */
  function tabRowKey(sessionId, windowId, tabId) {
    return `${sessionId}|${windowId}|${tabId}`;
  }

  /**
   * The first element, in document order, that reaches below the top of the viewport,
   * with its offset from that top. Takes { key, top, bottom } boxes; null when none does.
   */
  function pickScrollAnchor(boxes) {
    const box = boxes.find(({ bottom }) => bottom > 0);
    return box ? { key: box.key, offset: box.top } : null;
  }

  /** The scroll position that brings the anchor back to the offset it was at. */
  function anchoredScrollTop(scrollY, anchorTop, savedOffset) {
    return scrollY + anchorTop - savedOffset;
  }

  /**
   * Wraps an async task so that runs never overlap: asked while one is running, it runs
   * once more after it, however many times it was asked meanwhile. Every caller gets the
   * promise of the whole batch, which settles with the outcome of its last run.
   */
  function singleFlight(task) {
    let running = null;
    let again = false;
    return function run() {
      if (running) {
        again = true;
        return running;
      }
      running = (async () => {
        try {
          let failure;
          do {
            again = false;
            failure = undefined;
            try {
              await task();
            }
            catch (error) {
              failure = { error };
            }
          } while (again);
          if (failure) throw failure.error;
        }
        finally {
          running = null;
        }
      })();
      return running;
    };
  }

  function createSvgIcon(iconId, className) {
    const NS = 'http://www.w3.org/2000/svg';
    const svg = document.createElementNS(NS, 'svg');
    svg.setAttribute('class', className);
    svg.setAttribute('aria-hidden', 'true');
    svg.setAttribute('focusable', 'false');
    svg.setAttribute('data-icon', iconId);
    const use = document.createElementNS(NS, 'use');
    use.setAttribute('href', `img/icons.svg#${iconId}`);
    svg.appendChild(use);
    return svg;
  }

  function createEl(elType, attributes, text) {
    var el = document.createElement(elType);
    attributes = attributes || {};
    el = setElAttributes(el, attributes);
    el.textContent = text || '';
    return el;
  }

  function setElAttributes(el, attributes) {
    for (let key in attributes) {
      if (attributes.hasOwnProperty(key)) {
        el.setAttribute(key, attributes[key]);
      }
    }
    return el;
  }

  return {
    createSessionHtml,
    createWindowHtml,
    createTabHtml,
    tabRowKey,
    pickScrollAnchor,
    anchoredScrollTop,
    singleFlight,
  };
})();
