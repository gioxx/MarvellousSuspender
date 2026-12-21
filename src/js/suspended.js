import  { gsChrome }              from './gsChrome.js';
import  { gsFavicon }             from './gsFavicon.js';
import  { gsIndexedDb }           from './gsIndexedDb.js';
import  { gsMascot }              from './gsMascot.js';
import  { gsStorage }             from './gsStorage.js';
import  { gsUtils }               from './gsUtils.js';
import  { tgs }                   from './tgs.js';

(() => {

  function addWatermarkHandler() {
    document.querySelector('.watermark').onclick = () => {
      chrome.tabs.create({ url: chrome.runtime.getURL('about.html') });
    };
  }

  async function showUnsuspendAnimation() {
    if (document.body.classList.contains('img-preview-mode')) {
      document.getElementById('refreshSpinner').classList.add('spinner');
    } else {
      document.body.classList.add('waking');
      document.getElementById('snoozyImg').src = await gsMascot.resolveUrl('img/snoozy_tab_awake.svg');
      document.getElementById('snoozySpinner').classList.add('spinner');
    }
  }

  function buildUnsuspendTabHandler(tab) {
    return async (e) => {
      e.preventDefault();
      e.stopPropagation();
      if (e.target.id === 'setKeyboardShortcut') {
        chrome.tabs.create({ url: 'chrome://extensions/shortcuts' });
      }
      else if (e.which === 1) {
        await showUnsuspendAnimation();
        await tgs.unsuspendTab(tab);
      }
    };
  }

  function cleanUrl(urlStr) {
    // remove scheme
    if (urlStr.indexOf('//') > 0) {
      urlStr = urlStr.substring(urlStr.indexOf('//') + 2);
    }
    // remove query string
    let match = urlStr.match(/\/?[?#]+/);
    if (match) {
      urlStr = urlStr.substring(0, match.index);
    }
    // remove trailing slash
    match = urlStr.match(/\/$/);
    if (match) {
      urlStr = urlStr.substring(0, match.index);
    }
    return urlStr;
  }

  async function getPreviewUri(suspendedUrl, previewMode) {
    // Disabled, viewport, or full-page preview
    if (!previewMode || previewMode === '0') return null;
    const originalUrl = gsUtils.getOriginalUrl(suspendedUrl);
    const preview = await gsIndexedDb.fetchPreviewImage(originalUrl);
    let previewUri = null;
    if (
      preview &&
      preview.img &&
      preview.img !== null &&
      preview.img !== 'data:,' &&
      preview.img.length > 10000
    ) {
      previewUri = preview.img;
    }
    return previewUri;
  }

  function setUrl(url) {
    const gsTopBarUrl = document.getElementById('gsTopBarUrl');
    gsTopBarUrl.textContent = cleanUrl(url);
    gsTopBarUrl.setAttribute('href', url);
    gsTopBarUrl.onmousedown = function(event) { event.stopPropagation(); };
  }

  function showContents() {
    document.body.classList.add('visible');
  }

  function buildImagePreview(tab, previewUri) {
    return new Promise(async (resolve) => {
      const previewEl = document.createElement('div');
      const bodyEl = document.getElementsByTagName('body')[0];
      previewEl.setAttribute('id', 'gsPreviewContainer');
      previewEl.classList.add('gsPreviewContainer');
      previewEl.innerHTML = document.getElementById(
        'previewTemplate',
      ).innerHTML;
      const unsuspendTabHandler = buildUnsuspendTabHandler(tab);
      previewEl.onclick = unsuspendTabHandler;
      gsUtils.localiseHtml(previewEl);
      bodyEl.appendChild(previewEl);

      const previewImgEl = document.getElementById('gsPreviewImg');
      const onLoadedHandler = function() {
        previewImgEl.removeEventListener('load', onLoadedHandler);
        previewImgEl.removeEventListener('error', onLoadedHandler);
        resolve();
      };
      previewImgEl.setAttribute('src', previewUri);
      previewImgEl.addEventListener('load', onLoadedHandler);
      previewImgEl.addEventListener('error', onLoadedHandler);
    });
  }

  async function toggleImagePreviewVisibility(tab, previewMode, previewUri) {
    const builtImagePreview =
      document.getElementById('gsPreviewContainer') !== null;
    if (
      !builtImagePreview &&
      previewUri &&
      previewMode &&
      previewMode !== '0'
    ) {
      await buildImagePreview(tab, previewUri);
    }
    else {
      addWatermarkHandler();
    }

    if (!document.getElementById('gsPreviewContainer')) {
      return;
    }
    document.body.classList.toggle('preview-scrollable', previewMode === '2');
    document.body.classList.toggle('img-preview-mode', previewMode !== '0' && !!previewUri);
  }

  function setCommand(command) {
    const hotkeyEl = document.getElementById('hotkeyWrapper');
    if (command) {
      const commandEl = document.createElement('span');
      commandEl.className = 'hotkeyCommand';
      commandEl.textContent = '(' + command + ')';
      hotkeyEl.replaceChildren(commandEl);
    }
    else {
      const linkEl = document.createElement('a');
      linkEl.id = 'setKeyboardShortcut';
      linkEl.setAttribute('href', '#');
      gsUtils.setLocalisedContent(linkEl, gsUtils.getMessage('js_suspended_hotkey_to_reload'));
      hotkeyEl.replaceChildren(linkEl);
    }
  }

  function setGoToUpdateHandler() {
    document.getElementById('gotoUpdatePage').onclick = async (e) => {
      e.stopPropagation();
      await gsChrome.tabsCreate(chrome.runtime.getURL('update.html'));
    };
  }

  function setFaviconMeta(faviconMeta) {
    document.getElementById('gsTopBarImg').setAttribute('src', faviconMeta.normalisedDataUrl);
    document.getElementById('gsFavicon').setAttribute('href', faviconMeta.transparentDataUrl);
  }

  function setReason(reason) {
    let reasonMsgEl = document.getElementById('reasonMsg');
    if (!reasonMsgEl) {
      reasonMsgEl = document.createElement('div');
      reasonMsgEl.setAttribute('id', 'reasonMsg');
      reasonMsgEl.classList.add('reasonMsg');
      const containerEl = document.getElementById('suspendedMsg-instr');
      containerEl.insertBefore(reasonMsgEl, containerEl.firstChild);
    }
    gsUtils.setLocalisedContent(reasonMsgEl, reason);
  }

  function setScrollPosition(scrollPosition, previewMode) {
    const scrollPosAsInt = (scrollPosition && parseInt(scrollPosition)) || 0;
    const scrollImagePreview = previewMode === '2';
    if (scrollImagePreview && scrollPosAsInt > 15) {
      const offsetScrollPosition = scrollPosAsInt + 151;
      document.body.scrollTop = offsetScrollPosition;
      document.documentElement.scrollTop = offsetScrollPosition;
    } else {
      document.body.scrollTop = 0;
      document.documentElement.scrollTop = 0;
    }
  }

  function updateMascotContrast() {
    const isDark = document.body.classList.contains('dark');
    document.querySelector('.snoozyWrapper').classList.toggle('mascotLowContrast', isDark);
  }

  function setTheme(theme, isLowContrastFavicon) {
    gsUtils.setPageTheme(window, theme);
    if (theme === 'dark' && isLowContrastFavicon) {
      document.getElementById('faviconWrap').classList.add('faviconWrapLowContrast');
    } else {
      document.getElementById('faviconWrap').classList.remove('faviconWrapLowContrast');
    }
    updateMascotContrast();
  }

  function setTitle(title) {
    document.title = title;
    document.getElementById('gsTitle').textContent = title;
    const gsTopBarTitle = document.getElementById('gsTopBarTitle');
    gsTopBarTitle.textContent = title;
    // Prevent unsuspend by parent container
    // Using mousedown event otherwise click can still be triggered if
    // mouse is released outside of this element
    gsTopBarTitle.onmousedown = function(e) {
      e.stopPropagation();
    };
  }

  // This function has been disabled below, and replaced by showing 1 new tab when an update is available
  async function setUpdateBanner() {
    // Check if there are updates
    const update = await gsStorage.getOption(gsStorage.UPDATE_AVAILABLE);
    if (update) {
      document.getElementById('tmsUpdateAvailable').classList.add('update-available');
    }
    setGoToUpdateHandler();
  }

  let _unloadHandlerRegistered = false;

  // Kept as mutable module state rather than a value closed over by the beforeunload
  // handler below, so that toggling the option in options.js while this suspended page
  // is already loaded takes effect immediately via the chrome.storage.onChanged listener
  // further down — without adding a storage read inside the handler itself (see the note
  // on setUnloadTabHandler for why that read can't happen there).
  let _reloadUnsuspendBackground = false;

  // Set once the unsuspend click handlers are attached. A quick init leaves them out, and
  // the page turns visible anyway (localisation unhides it), so the check on focus asks
  // for this, not for visibility alone (#593).
  let _handlersAttached = false;

  // What a quick init skipped, kept until the page is shown: a tab opened before the
  // browser discards it finishes its own setup then (#593).
  let _deferredInit = null;
  let _fullInitsRunning = 0;

  // Set while a hidden page owes a preview: it is built when the page is first shown,
  // with the setting as it is then. A preview is a large image, and a browser restart, a
  // session restore or turning previews on would otherwise make every suspended tab read
  // and keep its own at once (#583).
  let _deferredPreview = null;

  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState !== 'visible') return;
    if (_deferredInit) {
      const { tab, sessionId } = _deferredInit;
      _deferredInit = null;
      // The full init below builds the preview itself, the page being on screen.
      _deferredPreview = null;
      initTab(tab, sessionId, false).catch((error) => {
        gsUtils.warning('suspended', 'deferred initTab', error);
      });
      return;
    }
    if (_deferredPreview) {
      const { tab } = _deferredPreview;
      _deferredPreview = null;
      currentPreviewMode()
        .then((previewMode) => isPreviewOn(previewMode) && showPreview(tab, previewMode))
        .catch((error) => {
          gsUtils.warning('suspended', 'deferred preview', error);
        });
    }
  });

  // gsStorage persists all options as one blob under the 'gsSettings' key (see
  // gsStorage.saveSettings), not as individual per-option keys, so the change has to be
  // picked out of that blob's newValue rather than matched by RELOAD_UNSUSPEND_BACKGROUND
  // directly.
  if (typeof chrome !== 'undefined' && chrome.storage) {
    chrome.storage.onChanged.addListener((changes, areaName) => {
      if (areaName === 'local' && 'gsSettings' in changes) {
        const newSettings = changes.gsSettings.newValue;
        if (newSettings && gsStorage.RELOAD_UNSUSPEND_BACKGROUND in newSettings) {
          _reloadUnsuspendBackground = !!newSettings[gsStorage.RELOAD_UNSUSPEND_BACKGROUND];
        }
      }
    });
  }

  // reloadUnsuspendBackground is resolved by the caller (at initTab time, no time
  // pressure there) rather than re-fetched inside the beforeunload handler below.
  // Chrome gives beforeunload no guarantee that pending async work finishes before
  // the page is actually torn down — every extra `await` in the handler (a settings
  // lookup, a diagnostic read, isCurrentFocusedTab()'s own storage reads) is more
  // time for a multi-tab reload to lose that race. With several tabs reloaded
  // together, contending for the same chrome.storage IPC, that's exactly what
  // happened in testing: a random subset of tabs failed to unsuspend each run,
  // a different subset every time, because whichever write hadn't resolved yet
  // when the page died simply never landed. Cutting the pre-write hops from ~4
  // down to 1 (the actual storage write) shrinks that window.
  async function setUnloadTabHandler(tab, reloadUnsuspendBackground) {
    _reloadUnsuspendBackground = reloadUnsuspendBackground;

    // initTab() re-runs (without quickInit) whenever checkQueue reinitialises an
    // unresponsive suspended tab, which would otherwise call this again and stack a
    // second beforeunload listener carrying its own captured `tab` snapshot. Both
    // listeners would then race to write STATE_UNLOADED_URL on the actual unload,
    // non-deterministically, since each write is an async storage call — whichever
    // resolves last wins, independent of which snapshot is actually correct. Only
    // the first registration is needed: the suspended.html URL itself never changes
    // for the lifetime of a suspended tab, so the first capture stays valid.
    if (_unloadHandlerRegistered) return;
    _unloadHandlerRegistered = true;

    // beforeunload event will get fired if: the tab is refreshed, the url is changed,
    // the tab is closed, or the tab is frozen by chrome ??
    // when this happens the STATE_UNLOADED_URL gets set with the suspended tab url
    // if the tab is refreshed, then on reload the url will match and the tab will unsuspend
    // if the url is changed then on reload the url will not match
    // if the tab is closed, the reload will never occur
    addEventListener('beforeunload', async (event) => {
      if (_reloadUnsuspendBackground || await tgs.isCurrentFocusedTab(tab)) {
        await tgs.setTabStatePropForTabId(tab.id, tgs.STATE_UNLOADED_URL, tab.url);
        gsUtils.log(tab.id, 'BeforeUnload triggered, marked as reload', tab.url);
      }
      else {
        gsUtils.log( tab.id, 'Ignoring beforeUnload as tab is not currently focused.', );
      }
    });
  }

  function setWatermark() {
    const div = document.getElementById('watermark');
    if (div) {
      div.textContent = `${chrome.runtime.getManifest().name} v${chrome.runtime.getManifest().version}`;
    }
  }

  async function setUnsuspendTabHandlers(tab) {
    const unsuspendTabHandler = buildUnsuspendTabHandler(tab);
    document.getElementById('gsTopBarUrl').onclick = unsuspendTabHandler;
    document.getElementById('gsTopBar').onmousedown = unsuspendTabHandler;
    document.getElementById('suspendedMsg').onclick = unsuspendTabHandler;
    document.getElementById('tmsUpdateAvailable').onclick = unsuspendTabHandler;
  }

  async function initTab(tab, sessionId, quickInit) {

    const suspendedUrl = tab.url;

    // Set sessionId for subsequent checks
    document.sessionId = sessionId;

    // Set title
    const title = gsUtils.getSuspendedTitle(suspendedUrl);
    setTitle(title);

    const optionsPromise  = gsStorage.getSettings();
    const faviconMetaPromise = gsFavicon.getFaviconMeta(tab);

    const options = await optionsPromise;
    if (options[gsStorage.APPEND_URL_TO_TITLE]) {
      const originalUrl = gsUtils.getOriginalUrl(suspendedUrl);
      if (originalUrl) {
        document.title = title + ' · ' + originalUrl;
      }
    }

    // await setUpdateBanner();
    setWatermark();

    // Set faviconMeta
    const faviconMeta = await faviconMetaPromise;
    setFaviconMeta(faviconMeta);

    await setUnloadTabHandler(tab, options[gsStorage.RELOAD_UNSUSPEND_BACKGROUND]);

    // quickInit skips the heavy setup below (preview, unsuspend click handlers, etc.)
    // for tabs about to be discarded anyway, but that also means it never registers
    // the beforeunload listener the "reload also unsuspends background tabs" option
    // depends on — a background tab suspended with "Discard after suspend" on always
    // takes this path, silently defeating that option regardless of its own state.
    // A page already on screen gets the full setup now: nothing would complete it later.
    if (quickInit && document.visibilityState !== 'visible') {
      _deferredInit = { tab, sessionId };
      return;
    }
    _deferredInit = null;
    // Counted as initialised while it runs: the check on focus would otherwise start a
    // second full init alongside this one.
    _fullInitsRunning++;
    try {
      const originalUrl = gsUtils.getOriginalUrl(suspendedUrl);

      // Add event listeners
      await setUnsuspendTabHandlers(tab);
      _handlersAttached = true;

      // Set imagePreview: a hidden page builds it when it is first shown
      const previewMode = options[gsStorage.SCREEN_CAPTURE];
      const deferPreview = mayDeferPreview(previewMode);
      const previewUriPromise = deferPreview ? Promise.resolve(null) : getPreviewUri(suspendedUrl, previewMode);
      const suspendReasonIntPromise = tgs.getTabStatePropForTabId(tab.id, tgs.STATE_SUSPEND_REASON);

      const previewUri = await previewUriPromise;
      await toggleImagePreviewVisibility( tab, previewMode, previewUri, );
      // Registered only now: a preview built while the line above was still running
      // would have been switched off by it.
      if (deferPreview) {
        await updatePreviewMode(tab, previewMode);
      }

      // Set theme
      const theme = options[gsStorage.THEME];
      const isLowContrastFavicon = faviconMeta.isDark;
      setTheme(theme, isLowContrastFavicon);

      // Set url
      setUrl(originalUrl);

      // Set reason
      let suspendReason = null;
      const suspendReasonInt = await suspendReasonIntPromise;
      if (suspendReasonInt === 3) {
        suspendReason = gsUtils.getMessage('js_suspended_low_memory');
      }
      setReason(suspendReason);

      // Show the view
      // NOTE: must not be gated behind setCommand()/chrome.commands.getAll() below, that
      // call can be slow (#320), and unsuspend click handlers are already attached above,
      // so there's no reason to keep the page hidden/non-interactive while waiting on it.
      showContents();

      // Set scrollPosition (must come after showing page contents)
      const scrollPosition = gsUtils.getSuspendedScrollPosition(suspendedUrl);
      setScrollPosition(scrollPosition, previewMode);
      await tgs.setTabStatePropForTabId(tab.id, tgs.STATE_SCROLL_POS, scrollPosition);
      // const whitelisted = gsUtils.checkWhiteList(originalUrl);

      // Set command (cosmetic hotkey label only, fetched after the page is already visible/interactive)
      setCommand(await tgs.getSuspensionToggleHotkey());
    }
    finally {
      _fullInitsRunning--;
    }
  }


  function loadToastTemplate() {
    const toastEl = document.createElement('div');
    toastEl.setAttribute('id', 'disconnectedNotice');
    toastEl.classList.add('toast-wrapper');
    toastEl.innerHTML = document.getElementById('toastTemplate').innerHTML;
    gsUtils.localiseHtml(toastEl);
    document.getElementsByTagName('body')[0].appendChild(toastEl);
  }

  function showNoConnectivityMessage() {
    if (!document.getElementById('disconnectedNotice')) {
      loadToastTemplate();
    }
    const noticeEl = document.getElementById('disconnectedNotice');
    noticeEl.classList.remove('toast-active');
    setTimeout(function() {
      noticeEl.classList.add('toast-active');
    }, 50);
  }

  function isPreviewOn(previewMode) {
    return !!previewMode && previewMode !== '0';
  }

  // Only a hidden page that has no preview yet waits: one already built is in memory, and
  // its mode is switched at once like a page on screen.
  function mayDeferPreview(previewMode) {
    return isPreviewOn(previewMode) && document.visibilityState !== 'visible'
      && !document.getElementById('gsPreviewContainer');
  }

  // Read from storage, not from this page's settings cache: the change event that clears
  // the cache can arrive after the message that announced the change.
  async function currentPreviewMode() {
    const settings = await gsStorage.fetchSettings();
    return settings[gsStorage.SCREEN_CAPTURE] ?? gsStorage.getSettingsDefaults()[gsStorage.SCREEN_CAPTURE];
  }

  async function showPreview(tab, previewMode) {
    const previewUri = await getPreviewUri(tab.url, previewMode);
    // Reading the preview takes a while: a change of the setting meanwhile wins.
    if (isPreviewOn(previewMode) && await currentPreviewMode() !== previewMode) return;
    await toggleImagePreviewVisibility(tab, previewMode, previewUri);
    const scrollPosition = gsUtils.getSuspendedScrollPosition(tab.url);
    setScrollPosition(scrollPosition, previewMode);
  }

  // A preview asked for while the page is hidden waits until it is shown; turning
  // previews off applies at once and drops one that was waiting.
  async function updatePreviewMode(tab, previewMode) {
    if (mayDeferPreview(previewMode)) {
      _deferredPreview = { tab };
      return;
    }
    _deferredPreview = null;
    await showPreview(tab, previewMode);
  }

  const HANDLED_MESSAGE_ACTIONS = new Set([
    'initTab', 'getSuspendInfo', 'updateCommand', 'updateTheme',
    'updateMascot', 'updatePreviewMode', 'showNoConnectivityMessage',
  ]);

  // chrome.runtime.sendMessage with no tabId broadcasts to every extension page
  // (this one included), not just its intended recipient (e.g. the service worker).
  // An async function listener always returns a Promise the instant it's invoked,
  // regardless of what it returns internally — so a synchronous dispatcher that
  // checks request.action first is the only reliable way to give Chrome a real,
  // immediate `false` for actions this page doesn't own, so it doesn't shadow
  // whichever listener the message was actually meant for.
  function messageRequestListener(request, sender, sendResponse) {
    if (!HANDLED_MESSAGE_ACTIONS.has(request.action)) {
      // Actions in INTERNAL_MESSAGE_ACTIONS are meant only for the service worker; see
      // the matching guard in options.js/updated.js.
      if (!gsUtils.INTERNAL_MESSAGE_ACTIONS.has(request.action)) {
        gsUtils.log('suspended', 'messageRequestListener', `Ignoring unhandled message: ${request.action}`);
      }
      return false;
    }
    // handleMessageRequest() is async, called here without an await (this listener has
    // to return synchronously — see the comment above) — an unhandled rejection inside it
    // (e.g. initTab()'s own awaited calls failing) previously meant sendResponse() was
    // simply never reached for that message. Chrome's messaging channel has no timeout of
    // its own: the sender's chrome.tabs.sendMessage() promise then hangs forever, not
    // just failing that one job but, for 'initTab' specifically, permanently occupying one
    // of tgs.js's five initSuspendedTab concurrency slots — enough of these and every
    // future suspended tab stays queued indefinitely. Calling sendResponse() from the
    // catch guarantees the sender's promise always eventually settles one way or another.
    handleMessageRequest(request, sender, sendResponse).catch((error) => {
      gsUtils.warning('suspended', 'messageRequestListener', request.action, error);
      sendResponse();
    });
    return true;
  }

  async function handleMessageRequest(request, sender, sendResponse) {
    gsUtils.log('suspended', 'messageRequestListener', request.action, request, sender);

    switch (request.action) {

      case 'initTab' : {
        // { action: 'initTab', tab, quickInit, sessionId: gsSession.getSessionId() }
        await initTab(request.tab, request.sessionId, request.quickInit);
        sendResponse();
        break;
      }
      case 'getSuspendInfo' : {
        // { action: 'getSuspendInfo', tab }
        let isVisible = false;
        const bodyEl = document.getElementsByTagName('body')[0];
        if (bodyEl) {
          isVisible = bodyEl.classList.contains('visible');
        }
        sendResponse({ sessionId: document.sessionId, isVisible, isInitialised: _handlersAttached || _fullInitsRunning > 0 });
        break;
      }
      case 'updateCommand' : {
        // { action: 'updateCommand', tabId: context.tabId }
        setCommand(await tgs.getSuspensionToggleHotkey());
        sendResponse();
        break;
      }
      case 'updateTheme' : {
        // { action: 'updateTheme', tab, theme, isLowContrastFavicon }
        setTheme(request.theme, request.isLowContrastFavicon);
        sendResponse();
        break;
      }
      case 'updateMascot' : {
        // { action: 'updateMascot' }
        await gsMascot.applyToDocument(document);
        updateMascotContrast();
        sendResponse();
        break;
      }
      case 'updatePreviewMode' : {
        // { action: 'updatePreviewMode', tab, previewMode }
        // @TODO preview mode might not work with the JSOB tab here
        await updatePreviewMode(request.tab, request.previewMode);
        sendResponse();
        break;
      }
      case 'showNoConnectivityMessage' : {
        // { action: 'showNoConnectivityMessage', tab: focusedTab }
        showNoConnectivityMessage();
        sendResponse();
        break;
      }
    }
  }

  // Registered as soon as the DOM is ready, decoupled from the full localisation chain
  // below (locale storage read, possible locale-file fetch, mascot/theme application) —
  // that chain has no fixed upper bound, especially with dozens of suspended pages
  // initialising concurrently (e.g. browser startup), and tgs.js's initTab message can
  // arrive as soon as this tab's status flips to 'complete'. Registering the listener
  // early instead of waiting on that whole chain closes the race at the source, rather
  // than relying on tgs.js retrying a fixed number of times against an unbounded wait.
  gsUtils.documentReadyAsPromised(window.document).then(() => {
    chrome.runtime.onMessage.addListener(messageRequestListener);
  });

  gsUtils.documentReadyAndLocalisedAsPromised(window).then(function() {
    gsUtils.log('suspended', 'documentReadyAndLocalisedAsPromised');
    // initSettings();
  });

})();
