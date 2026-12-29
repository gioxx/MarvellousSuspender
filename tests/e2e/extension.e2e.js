import { describe, it, expect, beforeAll, afterAll, afterEach } from 'vitest';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { startFixtureServer } from './lib/server.js';
import { unpackExtension } from './lib/extension.js';
import { launchChrome } from './lib/browser.js';
import { connect } from './lib/cdp.js';
import { waitFor } from './lib/waitFor.js';

// The packaged extension, loaded in a real browser with a throwaway profile. One browser
// for the whole file: every test opens its own tabs and closes them.

// The id the manifest "key" gives the extension, the same as on the Chrome Web Store.
const STORE_ID = 'noogafoofpebimajpfpamcfhoaifemoa';

// How long a forged placeholder is watched after the click. The control right after the
// forged cases goes through the same steps and does navigate, well inside this window.
const INERT_WINDOW = 1500;

let server;
let extension;
let chrome;
let cdp;
let worker;
let manifest;
let base;
let openTabs = [];

const placeholder = (uri, title = 'Fixture') => `${base}suspended.html#ttl=${encodeURIComponent(title)}&pos=0&uri=${uri}`;
const isPlaceholder = (url) => url.startsWith(`${base}suspended.html`);

// Every tab a test opens is closed after it, passed or failed: see afterEach.
async function openTab(url, options) {
  const tab = await cdp.openTab(url, options);
  openTabs.push(tab);
  return tab;
}

async function openPage(name = 'page.html') {
  const tab = await openTab(server.url(name));
  await cdp.waitForUrl(tab.targetId, `${name} to load`, (url) => url === server.url(name));
  await waitFor(`${name} to finish loading`, () => cdp.evaluate(tab.sessionId, 'document.readyState === "complete"'));
  return tab;
}

// An extension page, once chrome.* is there for it to use.
async function openExtensionPage(name, options) {
  const tab = await openTab(`${base}${name}`, options);
  await waitFor(`${name} to finish loading`, () => cdp.evaluate(tab.sessionId, `
    document.readyState === 'complete' && location.href.startsWith(${JSON.stringify(base)}) && !!globalThis.chrome?.runtime?.id
  `));
  return tab;
}

// suspended.js attaches the click handlers in initTab(), and before that a click lands on
// nothing. 'visible' alone does not say initTab() has run: localisation also adds it, as a
// fallback, and on a slow machine it gets there first. The url link is set after the
// handlers, so its href does.
const PLACEHOLDER_READY = `
  document.readyState === 'complete' && document.body.classList.contains('visible')
    && !!document.getElementById('suspendedMsg')
    && document.getElementById('gsTopBarUrl').hasAttribute('href')
`;

// Resolves once the page has rendered a frame since it was asked, or after a second if
// the browser is not producing frames for it.
const SETTLED_FRAME = `new Promise((resolve) => {
  setTimeout(resolve, 1000, false);
  requestAnimationFrame(() => requestAnimationFrame(() => resolve(true)));
})`;

// How long a page-initiated navigation gets before the page asks for it again. One that
// is going through takes well under a second. On CI, about one run in ten, the only one
// asked never left the page, and the case timed out before its click.
const NAVIGATION_RETRY = 3000;

// Sends the tab of a web page to a placeholder url, the way any page can, and waits for
// the placeholder to be ready for a click.
async function navigateToPlaceholder(tab, url) {
  const page = await cdp.urlOf(tab.targetId);
  await cdp.evaluate(tab.sessionId, SETTLED_FRAME);
  // The page itself asks, and only while it is still the page: once the placeholder has
  // committed, this session evaluates in it, and a navigation the extension's own page
  // started would not be the one a web page can forge.
  const ask = `location.href === ${JSON.stringify(page)} && (window.location.assign(${JSON.stringify(url)}), true)`;
  let attempts = 0;
  let askedAt = 0;
  let seen;
  try {
    await waitFor(`the placeholder to load (target ${tab.targetId})`, async () => {
      seen = await cdp.urlOf(tab.targetId);
      if (seen !== undefined && isPlaceholder(seen)) return true;
      if (Date.now() - askedAt >= NAVIGATION_RETRY) {
        askedAt = Date.now();
        if (await cdp.evaluate(tab.sessionId, ask)) attempts++;
      }
      return false;
    });
  }
  catch (error) {
    throw new Error(`${error.message}; the page asked ${attempts} time(s), the tab was last at ${seen}`, { cause: error });
  }
  const sessionId = await cdp.attach(tab.targetId);
  await waitFor('the placeholder to be ready for a click', () => cdp.evaluate(sessionId, PLACEHOLDER_READY));
  return sessionId;
}

// Resolves with every url the tab was seen at during the window.
async function urlsDuring(tab, duration) {
  const seen = new Set();
  const end = Date.now() + duration;
  while (Date.now() < end) {
    seen.add(await cdp.urlOf(tab.targetId));
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  return [...seen];
}

beforeAll(async () => {
  server = await startFixtureServer();
  extension = await unpackExtension();
  manifest = JSON.parse(await readFile(join(extension.dir, 'manifest.json'), 'utf8'));
  chrome = await launchChrome({ extensionDir: extension.dir });
  cdp = await connect(chrome.port);

  // The worker's target shows up before its script has run, and a session attached that
  // early has no chrome.* yet: keep looking until one answers with the extension's id.
  const id = await waitFor('the extension service worker to be running', async () => {
    const target = (await cdp.targets())
      .find(({ type, url }) => type === 'service_worker' && url.endsWith('/js/background.js'));
    if (!target) return undefined;
    const sessionId = await cdp.attach(target.targetId);
    const runtimeId = await cdp.evaluate(sessionId, 'globalThis.chrome?.runtime?.id').catch(() => undefined);
    // a session that did not answer would still report the worker's exceptions, twice
    if (runtimeId) worker = sessionId;
    else await cdp.detach(sessionId);
    return runtimeId;
  }, { timeout: 30000 });
  base = `chrome-extension://${id}/`;
});

afterEach(async () => {
  const tabs = openTabs;
  openTabs = [];
  await Promise.allSettled(tabs.map((tab) => cdp.closeTab(tab)));
});

afterAll(async () => {
  // each one on its own: a close that fails must not keep the others from running
  const closed = await Promise.allSettled([
    (async () => {
      await cdp?.close();
      await chrome?.close();
    })(),
    extension?.remove(),
    server?.close(),
  ]);
  const failed = closed.filter(({ status }) => status === 'rejected').map(({ reason }) => reason);
  if (failed.length) throw new AggregateError(failed, 'Could not clean up after the run');
});

describe('the package', () => {
  it('installs under the store id', () => {
    expect(base).toBe(`chrome-extension://${STORE_ID}/`);
  });

  it('runs the version and the content security policy it was packaged with', async () => {
    const running = await cdp.evaluate(worker, 'chrome.runtime.getManifest()');
    expect(running.version).toBe(manifest.version);
    expect(running.content_security_policy.extension_pages).toBe(manifest.content_security_policy.extension_pages);
    expect(running.content_security_policy.extension_pages).toMatch(/(^|;)\s*frame-ancestors 'none'\s*(;|$)/);
  });

  it('opens the options page on first install', async () => {
    const page = await waitFor('the first-install page', async () => (await cdp.targets())
      .find(({ type, url }) => type === 'page' && url.startsWith(`${base}options.html`)));
    expect(page.url).toContain('firstTime');
  });

  it('renders the options page', async () => {
    const tab = await openTab(`${base}options.html`);
    const controls = await waitFor('the options to render', () => cdp.evaluate(tab.sessionId, `
      document.readyState === 'complete' && document.querySelectorAll('input, select').length
    `));
    expect(controls).toBeGreaterThan(5);
  });
});

describe('the context menu', () => {
  // Asking for an id that exists fails with a duplicate-id error: that is how presence is
  // read. 'present', 'absent', or the error when create() failed for any other reason.
  const presenceOf = (id) => cdp.evaluate(worker, `new Promise((resolve) => {
    chrome.contextMenus.create({ id: ${JSON.stringify(id)}, title: 'probe', contexts: ['page'] }, () => {
      const error = chrome.runtime.lastError?.message;
      if (!error) chrome.contextMenus.remove(${JSON.stringify(id)}, () => resolve('absent'));
      else resolve(/duplicate id/i.test(error) ? 'present' : error);
    });
  })`);

  it('is built to the end, once', async () => {
    await waitFor('the rebuild to be recorded as done', () => cdp.evaluate(worker, `
      chrome.storage.session.get('gsContextMenuRebuildDone').then((stored) => stored.gsContextMenuRebuildDone === true)
    `));
    expect(await presenceOf('open_link_in_suspended_tab')).toBe('present');
    expect(await presenceOf('open_session_history')).toBe('present');
    expect(await presenceOf('tms_e2e_no_such_item')).toBe('absent');
  });
});

describe('suspending and unsuspending', () => {
  it('suspends the active tab and brings it back on a click', async () => {
    const tab = await openPage();
    // the popup's own message, sent from an extension page opened behind the fixture
    // page, which stays the active tab of the window
    const sender = await openExtensionPage('about.html', { background: true });
    await cdp.activate(tab);
    await cdp.evaluate(sender.sessionId, 'chrome.runtime.sendMessage({ action: "suspendOne" }).then(() => true)');

    const suspended = await cdp.waitForUrl(tab.targetId, 'the tab to be suspended', isPlaceholder);
    expect(suspended).toContain(`uri=${server.url('page.html')}`);

    const sessionId = await cdp.attach(tab.targetId);
    await waitFor('the placeholder to be ready for a click', () => cdp.evaluate(sessionId, PLACEHOLDER_READY));
    expect(await cdp.evaluate(sessionId, 'document.getElementById("gsTopBarUrl").textContent')).toContain('127.0.0.1');

    await cdp.activate(tab);
    await cdp.click(sessionId, '#suspendedMsg');
    await cdp.waitForUrl(tab.targetId, 'the tab to be unsuspended', (url) => url === server.url('page.html'));

  });

  it('suspends an explicitly requested loading tab before its page finishes', async () => {
    const tab = await openTab(server.url('loading.html'));
    await cdp.waitForUrl(tab.targetId, 'loading.html to commit', (url) => url === server.url('loading.html'));
    await waitFor('loading.html to still be loading', () => cdp.evaluate(worker, `
      chrome.tabs.query({ url: ${JSON.stringify(server.url('loading.html'))} })
        .then(([tab]) => tab?.status === 'loading')
    `));

    const sender = await openExtensionPage('about.html', { background: true });
    await cdp.activate(tab);
    await waitFor('loading.html to be the active tab', () => cdp.evaluate(worker, `
      chrome.tabs.query({ active: true, currentWindow: true })
        .then(([tab]) => tab?.url === ${JSON.stringify(server.url('loading.html'))})
    `));
    await cdp.evaluate(sender.sessionId, 'chrome.runtime.sendMessage({ action: "suspendOne" }).then(() => true)');

    const suspended = await cdp.waitForUrl(
      tab.targetId,
      'the loading tab to be suspended',
      isPlaceholder,
      { timeout: 5000 },
    );
    expect(suspended).toContain(`uri=${server.url('loading.html')}`);
    expect(suspended).toContain(`ttl=${encodeURIComponent('Loading fixture page')}`);
  });

  it('wakes every tab when all are unsuspended while they are still being suspended (#633)', async () => {
    const sender = await openExtensionPage('about.html');
    await cdp.activate(sender);
    const count = 20;
    const ids = await cdp.evaluate(worker, `Promise.all(Array.from({ length: ${count} }, (_, i) =>
      chrome.tabs.create({ url: ${JSON.stringify(server.url('page.html'))} + '?' + i, active: false }).then((tab) => tab.id)))`);
    try {
      const pagesThat = (matches) => cdp.evaluate(worker, `
        Promise.all(${JSON.stringify(ids)}.map((id) => chrome.tabs.get(id))).then((tabs) => tabs.filter(${matches}).length)
      `);
      const awake = `(tab) => tab.status === 'complete' && tab.url.startsWith(${JSON.stringify(server.url('page.html'))})`;
      const asleep = `(tab) => tab.url.startsWith(${JSON.stringify(`${base}suspended.html`)})`;
      const send = (action) => cdp.evaluate(sender.sessionId, `chrome.runtime.sendMessage({ action: ${JSON.stringify(action)} }).then(() => true)`);
      await waitFor('the pages to load', async () => await pagesThat(awake) === count);

      // Unsuspending clears the alarm of each tab that is awake. A slow answer gives the queue
      // the time it has with hundreds of tabs.
      await cdp.evaluate(worker, `void (() => {
        const clear = globalThis.__alarmsClear = chrome.alarms.clear;
        chrome.alarms.clear = (...args) => new Promise((resolve) => setTimeout(resolve, 200)).then(() => clear.apply(chrome.alarms, args));
      })()`);
      await send('suspendAll');
      await waitFor('the first tab to be suspended', () => pagesThat(asleep), { interval: 10 });
      await send('unsuspendAll');
      await waitFor('every tab to be awake', async () => await pagesThat(awake) === count, { timeout: 10000 });
    }
    finally {
      await cdp.evaluate(worker, 'void (globalThis.__alarmsClear && (chrome.alarms.clear = globalThis.__alarmsClear))');
      await cdp.evaluate(worker, `chrome.tabs.remove(${JSON.stringify(ids)})`);
    }
  });
});

describe('a background tab that only had its quick setup', () => {
  // With "discard after suspend" on, a background placeholder gets a quick init without
  // its click handlers, because it is about to be discarded. Opened before the discard,
  // it has to finish its setup and wake on a click (#593).
  it('wakes on a click once it is opened', async () => {
    const setDiscardAfterSuspend = (value) => cdp.evaluate(worker, `
      chrome.storage.local.get('gsSettings').then(({ gsSettings }) =>
        chrome.storage.local.set({ gsSettings: { ...gsSettings, discardAfterSuspend: ${value} } })).then(() => true)
    `);
    await setDiscardAfterSuspend(true);
    try {
      const front = await openPage();
      await cdp.activate(front);
      const target = server.url('other.html');
      const tab = await openTab(placeholder(target, 'Quick'), { background: true });
      const sessionId = await cdp.attach(tab.targetId);
      // The quick init sets the session id and returns before the handlers and the url
      // link. Localisation unhides the page anyway, and a visible page is what the check on
      // focus accepts: opened before that, the tab would be reinitialised and pass.
      await waitFor('the quick init to have run and the page to be shown', () => cdp.evaluate(sessionId, `
        document.readyState === 'complete' && !!document.sessionId && document.body.classList.contains('visible')
      `));
      expect(await cdp.evaluate(sessionId, 'document.getElementById("gsTopBarUrl").hasAttribute("href")')).toBe(false);

      await cdp.activate(tab);
      await waitFor('the placeholder to be ready for a click', () => cdp.evaluate(sessionId, PLACEHOLDER_READY));
      await cdp.click(sessionId, '#suspendedMsg');
      await cdp.waitForUrl(tab.targetId, 'the tab to be unsuspended', (url) => url === target);
    }
    finally {
      await setDiscardAfterSuspend(false);
    }
  });
});

describe('the Tab Health page', () => {
  // Its restore suspends tabs from the page itself, in the page's own module instances.
  // With "discard in place of suspend" on, those suspensions hand the tab to the page's
  // discard manager, which the page never started (#613).
  it('discards a tab it suspends when discard in place of suspend is on', async () => {
    const setDiscardInPlace = (value) => cdp.evaluate(worker, `
      chrome.storage.local.get('gsSettings').then(({ gsSettings }) =>
        chrome.storage.local.set({ gsSettings: { ...gsSettings, discardInPlaceOfSuspend: ${value} } })).then(() => true)
    `);
    await setDiscardInPlace(true);
    try {
      const target = server.url('other.html?health=discard');
      const tab = await openTab(target, { background: true });
      await waitFor('the page to load', () => cdp.evaluate(tab.sessionId, 'document.readyState === "complete"'));
      const health = await openExtensionPage('health.html');
      // The same call the restore makes, from the page, with the page's own modules.
      await cdp.evaluate(health.sessionId, `(async () => {
        const { gsTabSuspendManager } = await import('/js/gsTabSuspendManager.js');
        const live = (await chrome.tabs.query({})).find(({ url }) => url === ${JSON.stringify(target)});
        gsTabSuspendManager.queueTabForSuspensionAsPromise(live, 1);
        return true;
      })()`);
      const discarded = await waitFor('the tab to be discarded', () => cdp.evaluate(worker, `
        chrome.tabs.query({ discarded: true }).then((tabs) => tabs.some(({ url }) => url === ${JSON.stringify(target)}) || undefined)
      `), { timeout: 10000 });
      expect(discarded).toBe(true);
    }
    finally {
      await setDiscardInPlace(false);
    }
  });
});

describe('the Tab Health restore', () => {
  // Opens a placeholder for each url, then clicks through to the restore on the page. With
  // `ownWindow` the page gets a window to itself, and the first tab is the one shown in the other.
  async function startRestore(urls, { ownWindow = false } = {}) {
    const tabs = [];
    for (const url of urls) {
      const tab = await openTab(placeholder(url), { background: true });
      await waitFor('the placeholder to be ready', () => cdp.evaluate(tab.sessionId, PLACEHOLDER_READY));
      await cdp.evaluate(tab.sessionId, 'globalThis.e2eBeforeRestore = true');
      tabs.push(tab);
    }

    const health = await openExtensionPage('health.html', { newWindow: ownWindow });
    await waitFor('the page to be set up', () => cdp.evaluate(health.sessionId, '!!document.getElementById("scanButton").onclick'));
    await cdp.evaluate(health.sessionId, 'document.getElementById("scanButton").click(), true');
    await waitFor('the scan to offer the restore', () => cdp.evaluate(health.sessionId, `
      getComputedStyle(document.getElementById('actionSection')).display !== 'none'
        && document.getElementById('actionButton').textContent === chrome.i18n.getMessage('html_health_restore_button', '1')
    `));
    if (ownWindow) await cdp.activate(tabs[0]);
    await cdp.evaluate(health.sessionId, 'document.getElementById("actionButton").click(), true');
    return { tabs, health };
  }

  const restoreEnds = (health, timeout) => waitFor('the restore to end', () => cdp.evaluate(health.sessionId,
    'document.getElementById("actionResults").textContent.trim() !== ""'), { timeout });

  // It opens one suspended tab per site for its favicon, suspends it again, then reloads
  // the other suspended tabs of the site. The reload used to reach the first tab too, while
  // it was still on its way back to its suspended page, and left it unsuspended (#598).
  it('leaves the tab it opened suspended, with its favicon, and reloads the others of the site', async () => {
    const urls = ['icon.html?restore=first', 'other.html?restore=second'].map((name) => server.url(name));
    const { tabs, health } = await startRestore(urls);
    await restoreEnds(health, 20000);

    await cdp.waitForUrl(tabs[0].targetId, 'the tab it opened to be suspended again', isPlaceholder, { timeout: 5000 });
    const seen = await urlsDuring(tabs[0], INERT_WINDOW);
    expect(seen).toHaveLength(1);
    expect(isPlaceholder(seen[0])).toBe(true);
    await waitFor('its suspended page to be a new one', () => cdp.evaluate(tabs[0].sessionId,
      'document.readyState === "complete" && !globalThis.e2eBeforeRestore'));
    // The page had been given the default icon when it was first suspended. The real one,
    // which Chrome has had since the page was opened, must not lose to that earlier answer.
    await waitFor('its favicon to be cached', () => cdp.evaluate(health.sessionId, `(async () => {
      const { gsFavicon } = await import('./js/gsFavicon.js');
      const { gsIndexedDb } = await import('./js/gsIndexedDb.js');
      const { gsUtils } = await import('./js/gsUtils.js');
      return gsFavicon.isFaviconMetaValid(await gsIndexedDb.fetchFaviconMeta(gsUtils.getRootUrl(${JSON.stringify(urls[0])}, true, false)));
    })()`), { timeout: 5000 });
    await waitFor('the other tab to have been reloaded', () => cdp.evaluate(tabs[1].sessionId,
      'document.readyState === "complete" && !globalThis.e2eBeforeRestore'));
  });

  // The restore suspends the tabs it opened by itself, a few seconds later: a tab the user has
  // switched to in the meantime was taken away while they were looking at it (#628).
  it('leaves a tab it opened alone once the user has switched to it', async () => {
    const urls = ['other.html?visited=first', 'page.html?visited=second'].map((name) => server.url(name));
    const { tabs, health } = await startRestore(urls);
    await cdp.waitForUrl(tabs[0].targetId, 'the restore to open the tab', (url) => url === urls[0]);
    await cdp.activate(tabs[0]);
    await waitFor('the page to load', () => cdp.evaluate(tabs[0].sessionId, 'document.readyState === "complete"'));
    await cdp.evaluate(tabs[0].sessionId, 'globalThis.e2eSeenByTheUser = true');

    await restoreEnds(health, 20000);
    expect(await urlsDuring(tabs[0], INERT_WINDOW)).toEqual([urls[0]]);
    // Not reloaded either: whatever was typed in the page would be gone.
    expect(await cdp.evaluate(tabs[0].sessionId, 'globalThis.e2eSeenByTheUser')).toBe(true);
    await waitFor('the other tab to have been reloaded', () => cdp.evaluate(tabs[1].sessionId,
      'document.readyState === "complete" && !globalThis.e2eBeforeRestore'));
  });

  // The tab is already the active one of its window, so only the focused window changes.
  it('leaves a tab it opened alone once the user has switched to its window', async () => {
    const url = server.url('other.html?visited=window');
    const { tabs, health } = await startRestore([url], { ownWindow: true });
    await cdp.waitForUrl(tabs[0].targetId, 'the restore to open the tab', (seen) => seen === url);
    // Headless Chrome reports every window as focused, and says one has gained focus only when
    // it comes back from being minimized.
    const before = await cdp.evaluate(worker, `(async () => {
      const { active, windowId } = (await chrome.tabs.query({})).find((tab) => tab.url === ${JSON.stringify(url)});
      const { focused } = await chrome.windows.update(windowId, { state: 'minimized' });
      await chrome.windows.update(windowId, { state: 'normal' });
      return { active, focused };
    })()`);
    // Otherwise this would be a switch between tabs, or none at all.
    expect(before).toEqual({ active: true, focused: false });

    await restoreEnds(health, 20000);
    expect(await urlsDuring(tabs[0], INERT_WINDOW)).toEqual([url]);
  });

  it('stops waiting to suspend a tab that is still loading once the user has switched to it', async () => {
    const url = server.url('loading.html?visited=loading');
    const { tabs, health } = await startRestore([url]);
    await waitFor('its suspension to be waiting for the page', () => cdp.evaluate(health.sessionId, `(async () => {
      const { gsTabSuspendManager } = await import('/js/gsTabSuspendManager.js');
      const live = (await chrome.tabs.query({})).find((tab) => tab.url === ${JSON.stringify(url)});
      return !!live && gsTabSuspendManager.getQueuedTabDetails(live)?.status === 'sleeping';
    })()`), { timeout: 12000 });
    await cdp.activate(tabs[0]);
    // Well before the 30 seconds the page would have been given.
    await restoreEnds(health, 5000);
    expect(await urlsDuring(tabs[0], INERT_WINDOW)).toEqual([url]);
  });
});

describe('the preview of a placeholder', () => {
  // A preview is a large image, and a browser restart, a session restore or turning
  // previews on gives every placeholder its preview at once. A page nobody looks at keeps
  // none: it builds its preview the first time it is shown (#583).
  const setScreenCapture = (value) => cdp.evaluate(worker, `
    chrome.storage.local.get('gsSettings').then(({ gsSettings }) =>
      chrome.storage.local.set({ gsSettings: { ...gsSettings, screenCapture: ${JSON.stringify(value)} } })).then(() => true)
  `);

  // A noise image, so its data url is well past the size below which a preview is ignored.
  async function storePreview(url) {
    const page = await openExtensionPage('about.html', { background: true });
    return cdp.evaluate(page.sessionId, `(async () => {
      const { gsIndexedDb } = await import('/js/gsIndexedDb.js');
      const canvas = document.createElement('canvas');
      canvas.width = 320;
      canvas.height = 200;
      const context = canvas.getContext('2d');
      const pixels = context.createImageData(canvas.width, canvas.height);
      for (let i = 0; i < pixels.data.length; i++) pixels.data[i] = (i % 4 === 3) ? 255 : Math.floor(Math.random() * 256);
      context.putImageData(pixels, 0, 0);
      await gsIndexedDb.addPreviewImage(${JSON.stringify(url)}, canvas.toDataURL('image/png'));
      return true;
    })()`);
  }

  const HAS_PREVIEW = '!!document.getElementById("gsPreviewContainer") && document.body.classList.contains("img-preview-mode")';
  const HAS_NO_PREVIEW = '!document.getElementById("gsPreviewContainer") && !document.body.classList.contains("img-preview-mode")';

  // Opens a placeholder behind the active tab and waits for its full setup.
  async function openHiddenPlaceholder(target, title) {
    const front = await openPage();
    await cdp.activate(front);
    const tab = await openTab(placeholder(target, title), { background: true });
    const sessionId = await cdp.attach(tab.targetId);
    await waitFor('the placeholder to be ready for a click', () => cdp.evaluate(sessionId, PLACEHOLDER_READY));
    expect(await cdp.evaluate(sessionId, 'document.visibilityState')).toBe('hidden');
    return { tab, sessionId };
  }

  // Long enough for the preview read from IndexedDB, which takes a few milliseconds.
  const settle = () => new Promise((resolve) => setTimeout(resolve, 1000));

  it('is built when a hidden placeholder is first shown', async () => {
    const target = server.url('other.html?preview=initial');
    await storePreview(target);
    await setScreenCapture('1');
    try {
      const { tab, sessionId } = await openHiddenPlaceholder(target, 'Preview');
      await settle();
      expect(await cdp.evaluate(sessionId, HAS_NO_PREVIEW)).toBe(true);

      await cdp.activate(tab);
      await waitFor('the preview to be built once the tab is shown', () => cdp.evaluate(sessionId, HAS_PREVIEW));
    }
    finally {
      await setScreenCapture('0');
    }
  });

  it('turned on while the placeholder is hidden waits until it is shown', async () => {
    const target = server.url('other.html?preview=turned-on');
    await storePreview(target);
    const { tab, sessionId } = await openHiddenPlaceholder(target, 'Preview later');
    try {
      await setScreenCapture('1');
      // What Options sends to every suspended tab when the setting changes.
      await cdp.evaluate(worker, `chrome.tabs.query({}).then(async (tabs) => {
        const tab = tabs.find(({ url }) => url === ${JSON.stringify(placeholder(target, 'Preview later'))});
        await chrome.tabs.sendMessage(tab.id, { action: 'updatePreviewMode', tab, previewMode: '1' });
        return true;
      })`);
      await settle();
      expect(await cdp.evaluate(sessionId, HAS_NO_PREVIEW)).toBe(true);

      await cdp.activate(tab);
      await waitFor('the preview to be built once the tab is shown', () => cdp.evaluate(sessionId, HAS_PREVIEW));
    }
    finally {
      await setScreenCapture('0');
    }
  });

  it('turned off while the placeholder is hidden is not built when it is shown', async () => {
    const target = server.url('other.html?preview=turned-off');
    await storePreview(target);
    await setScreenCapture('1');
    let shown;
    try {
      shown = await openHiddenPlaceholder(target, 'Preview off');
      await setScreenCapture('0');
      await cdp.evaluate(worker, `chrome.tabs.query({}).then(async (tabs) => {
        const tab = tabs.find(({ url }) => url === ${JSON.stringify(placeholder(target, 'Preview off'))});
        await chrome.tabs.sendMessage(tab.id, { action: 'updatePreviewMode', tab, previewMode: '0' });
        return true;
      })`);
    }
    finally {
      await setScreenCapture('0');
    }
    await cdp.activate(shown.tab);
    await waitFor('the placeholder to be shown', () => cdp.evaluate(shown.sessionId, 'document.visibilityState === "visible"'));
    await settle();
    expect(await cdp.evaluate(shown.sessionId, HAS_NO_PREVIEW)).toBe(true);
  });

  // The check on tabs reinitialises a placeholder it finds unresponsive, hidden or not.
  it('already built is kept when a hidden placeholder is initialised again', async () => {
    const target = server.url('other.html?preview=reinit');
    await storePreview(target);
    await setScreenCapture('1');
    try {
      const { tab, sessionId } = await openHiddenPlaceholder(target, 'Preview kept');
      await cdp.activate(tab);
      await waitFor('the preview to be built once the tab is shown', () => cdp.evaluate(sessionId, HAS_PREVIEW));
      const front = await openPage();
      await cdp.activate(front);
      await waitFor('the placeholder to be hidden', () => cdp.evaluate(sessionId, 'document.visibilityState === "hidden"'));

      const placeholderSession = await cdp.evaluate(sessionId, 'document.sessionId');
      await cdp.evaluate(worker, `chrome.tabs.query({}).then(async (tabs) => {
        const tab = tabs.find(({ url }) => url === ${JSON.stringify(placeholder(target, 'Preview kept'))});
        await chrome.tabs.sendMessage(tab.id, { action: 'initTab', tab, quickInit: false, sessionId: ${JSON.stringify(placeholderSession)} });
        return true;
      })`);
      await settle();
      expect(await cdp.evaluate(sessionId, HAS_PREVIEW)).toBe(true);
    }
    finally {
      await setScreenCapture('0');
    }
  });

  // The recovery page turns previews off by saving the setting alone, with no message to
  // the suspended tabs: a page shown later goes by the setting as it is then.
  it('turned off with no message to the placeholder is not built when it is shown', async () => {
    const target = server.url('other.html?preview=saved-off');
    await storePreview(target);
    await setScreenCapture('1');
    let shown;
    try {
      shown = await openHiddenPlaceholder(target, 'Preview saved off');
    }
    finally {
      await setScreenCapture('0');
    }
    await cdp.activate(shown.tab);
    await waitFor('the placeholder to be shown', () => cdp.evaluate(shown.sessionId, 'document.visibilityState === "visible"'));
    await settle();
    expect(await cdp.evaluate(shown.sessionId, HAS_NO_PREVIEW)).toBe(true);
  });
});

describe('a message sent to the whole extension', () => {
  // A bare runtime.sendMessage reaches every suspended page. One the page does not handle
  // must not be logged there: with captureLogs on, each of hundreds of pages wrote it to
  // IndexedDB (#583).
  it('is not logged by a suspended page that ignores it', async () => {
    const setCaptureLogs = (value) => cdp.evaluate(worker, `
      chrome.storage.local.set({ gsCaptureVerbose: ${value} }).then(() => true)
    `);
    await setCaptureLogs(true);
    try {
      const tab = await openTab(placeholder(server.url('other.html'), 'Quiet'));
      await waitFor('the placeholder to be ready', () => cdp.evaluate(tab.sessionId, PLACEHOLDER_READY));
      const sender = await openExtensionPage('about.html', { background: true });
      await cdp.evaluate(sender.sessionId, `
        chrome.runtime.sendMessage({ action: 'reportTabState', status: 'normal' }).catch(() => {}); true
      `);
      // A message the page does handle, so the test shows the page is logging at all.
      await cdp.evaluate(worker, `
        chrome.tabs.query({})
          .then((tabs) => tabs.find((t) => t.url.includes('ttl=Quiet')))
          .then((quiet) => chrome.tabs.sendMessage(quiet.id, { action: 'updateCommand' }))
          .then(() => true)
      `);
      const suspendedEntries = () => cdp.evaluate(sender.sessionId, `new Promise((resolve) => {
        const request = indexedDB.open('tgs');
        request.onsuccess = () => {
          const all = request.result.transaction('gsLogEntries').objectStore('gsLogEntries').getAll();
          all.onsuccess = () => resolve(all.result.filter((entry) => entry.src === 'suspended').map((entry) => entry.msg));
        };
        request.onerror = () => resolve(null);
      })`);
      // the page flushes its log buffer 1.5 s after the first entry
      const entries = await waitFor('the page to log the message it handled',
        async () => {
          const found = await suspendedEntries();
          return found?.some((msg) => msg.includes('updateCommand')) ? found : undefined;
        });
      expect(entries.filter((msg) => msg.includes('reportTabState'))).toEqual([]);
    }
    finally {
      await setCaptureLogs(false);
    }
  });
});

describe('the popup', () => {
  // The status line has a link only for some states; the click handler for that state
  // belongs on that link and on nothing else on the page.
  it('attaches the status action to the status link only', async () => {
    const tab = await openPage();
    const sender = await openExtensionPage('about.html', { background: true });
    await cdp.activate(tab);
    await cdp.evaluate(sender.sessionId, 'chrome.runtime.sendMessage({ action: "suspendOne" }).then(() => true)');
    await cdp.waitForUrl(tab.targetId, 'the tab to be suspended', isPlaceholder);
    const sessionId = await cdp.attach(tab.targetId);
    await waitFor('the placeholder to be ready', () => cdp.evaluate(sessionId, PLACEHOLDER_READY));

    // opened behind the suspended tab, which stays the highlighted one; showPopupContents
    // writes the version once setStatus has attached the status handler
    await cdp.activate(tab);
    const popup = await openExtensionPage('popup.html', { background: true });
    await waitFor('the popup to show the status', () => cdp.evaluate(popup.sessionId, `
      document.getElementById('brandVersion').textContent.startsWith('v')
        && document.getElementById('statusDetail').textContent
    `));
    expect(await cdp.evaluate(popup.sessionId, 'document.querySelectorAll("#statusDetail a").length')).toBe(0);

    // the suspended state has no status link: the backup reminder's Dismiss must not
    // carry the suspended state's action, which would unsuspend the tab
    await cdp.evaluate(popup.sessionId, 'document.getElementById("backupNudgeDismiss").click(), true');
    const seen = await urlsDuring(tab, INERT_WINDOW);
    expect(seen).toHaveLength(1);
    expect(isPlaceholder(seen[0])).toBe(true);
  });

  it('attaches the status action to the status link when the state has one', async () => {
    const tab = await openPage();
    await cdp.activate(tab);
    const popup = await openExtensionPage('popup.html', { background: true });
    await waitFor('the popup to show the status', () => cdp.evaluate(popup.sessionId, `
      document.getElementById('brandVersion').textContent.startsWith('v')
        && document.querySelectorAll('#statusDetail a').length === 1
    `));

    const clickListeners = async (selector) => {
      const { result } = await cdp.send('Runtime.evaluate', { expression: `document.querySelector(${JSON.stringify(selector)})` }, popup.sessionId);
      const { listeners } = await cdp.send('DOMDebugger.getEventListeners', { objectId: result.objectId }, popup.sessionId);
      return listeners.filter(({ type }) => type === 'click').length;
    };
    expect(await clickListeners('#statusDetail a')).toBe(1);
  });
});

describe('the Backup page', () => {
  // Snoozing the reminder must not hide the way to turn it off for good (#543).
  it('keeps the reminder opt-out reachable while the reminder is snoozed', async () => {
    const page = await openExtensionPage('backup.html');
    const nudge = (expression) => cdp.evaluate(page.sessionId, `
      import('./js/gsBackup.js').then(({ gsBackup }) => ${expression})
    `);
    const noteIsDisplayed = `getComputedStyle(document.getElementById('backupNudgeNote')).display !== 'none'`;

    await nudge('gsBackup.dismissBackupNudge()');
    expect(await nudge('gsBackup.shouldShowBackupNudge()')).toBe(false);
    const snoozed = await openExtensionPage('backup.html');
    await waitFor('the note with the opt-out', () => cdp.evaluate(snoozed.sessionId, noteIsDisplayed));

    await cdp.evaluate(snoozed.sessionId, 'document.getElementById("backupNudgeOptOut").click(), true');
    await waitFor('the opt-out to be saved', () => nudge('gsBackup.isBackupNudgeActive().then((active) => !active)'));
    // The page hides the note only once the choice has been saved.
    await waitFor('the note to be hidden', () => cdp.evaluate(snoozed.sessionId, `!(${noteIsDisplayed})`));
  });
});

describe('a placeholder url forged by a web page', () => {
  it.each([
    ['chrome:', 'chrome://settings/'],
    ['chrome:', 'chrome://extensions/'],
    ['data:', 'data:text/html,<h1>forged</h1>'],
    ['javascript:', 'javascript:alert(1)'],
    ['about:', 'about:blank'],
    ['view-source:', 'view-source:https://example.com/'],
    ['chrome-extension:', 'options.html'],
  ])('stays where it is on a click when it points at a %s url (%s)', async (scheme, uri) => {
    const target = scheme === 'chrome-extension:' ? `${base}${uri}` : uri;
    const tab = await openPage();
    const sessionId = await navigateToPlaceholder(tab, placeholder(target, 'Forged'));

    await cdp.activate(tab);
    await cdp.click(sessionId, '#suspendedMsg');

    const seen = await urlsDuring(tab, INERT_WINDOW);
    expect(seen).toHaveLength(1);
    expect(isPlaceholder(seen[0])).toBe(true);
  });

  it('unsuspends on a click when it points at an http url, through the same steps', async () => {
    const tab = await openPage();
    const sessionId = await navigateToPlaceholder(tab, placeholder(server.url('other.html'), 'Control'));

    await cdp.activate(tab);
    await cdp.click(sessionId, '#suspendedMsg');

    await cdp.waitForUrl(tab.targetId, 'the control to be unsuspended', (url) => url === server.url('other.html'), { timeout: INERT_WINDOW });
  });

  it('cannot be framed by a web page', async () => {
    const tab = await openPage();
    await cdp.send('Target.setAutoAttach', { autoAttach: true, waitForDebuggerOnStart: false, flatten: true }, tab.sessionId);
    const framesBefore = (await cdp.targets()).filter(({ type }) => type === 'iframe').map(({ targetId }) => targetId);

    await cdp.evaluate(tab.sessionId, `(() => {
      const frame = document.createElement('iframe');
      frame.src = ${JSON.stringify(placeholder(server.url('other.html'), 'Framed'))};
      document.body.appendChild(frame);
      return true;
    })()`);

    // the frame's target keeps the url that was asked for; what it loaded is what counts
    const frame = await waitFor('the frame to be there', async () => (await cdp.targets())
      .find(({ type, targetId }) => type === 'iframe' && !framesBefore.includes(targetId)));
    const frameSession = await cdp.attach(frame.targetId);
    const loaded = await waitFor('the frame to settle', () => cdp.evaluate(frameSession, `
      document.readyState === 'complete' && { href: location.href, placeholder: !!document.getElementById('suspendedMsg') }
    `));
    expect(loaded.href).toBe('chrome-error://chromewebdata/');
    expect(loaded.placeholder).toBe(false);
  });
});

describe('text from outside the extension', () => {
  it('shows the original url as text', async () => {
    const original = 'https://example.com/<b id=probe>shown</b><a id=probelink href=https:example.org>x</a>';
    const tab = await openPage();
    const sessionId = await navigateToPlaceholder(tab, `${base}suspended.html#ttl=Url&pos=0&url=${encodeURIComponent(original)}`);

    const shown = await cdp.evaluate(sessionId, `(() => {
      const el = document.getElementById('gsTopBarUrl');
      return { text: el.textContent, elements: el.children.length, probes: document.querySelectorAll('#probe, #probelink').length };
    })()`);
    expect(shown).toEqual({ text: 'example.com/<b id=probe>shown</b><a id=probelink href=https:example.org>x</a>', elements: 0, probes: 0 });
  });

  it.each([
    ['Fish &amp; Chips'],
    ['A <b id=probe>title</b>'],
  ])('shows the page title as text (%s)', async (title) => {
    const tab = await openPage();
    const sessionId = await navigateToPlaceholder(tab, placeholder(server.url('other.html'), title));

    const shown = await cdp.evaluate(sessionId, `(() => ({
      tabTitle: document.title.split(' \u00b7 ')[0],
      topBar: document.getElementById('gsTopBarTitle').textContent,
      elements: document.getElementById('gsTopBarTitle').children.length,
    }))()`);
    expect(shown).toEqual({ tabTitle: title, topBar: title, elements: 0 });
  });

  // The value of data-i18n is what localiseHtml renders once the __MSG_key__ in it is
  // replaced: a localised string goes through the same steps.
  it('renders a localised string as text, except the few tags it allows', async () => {
    const tab = await openExtensionPage('about.html');
    const rendered = await cdp.evaluate(tab.sessionId, `(async () => {
      const { gsUtils } = await import('./js/gsUtils.js');
      const parent = document.createElement('div');
      const el = document.createElement('span');
      el.setAttribute('data-i18n', 'see <a id="probelink" href="https://example.org">here</a> or <strong class="x">this</strong>\\nnext');
      parent.appendChild(el);
      gsUtils.localiseHtml(parent);
      return { html: el.innerHTML, links: el.querySelectorAll('a').length };
    })()`);
    expect(rendered).toEqual({
      html: 'see &lt;a id="probelink" href="https://example.org"&gt;here&lt;/a&gt; or <strong>this</strong><br>next',
      links: 0,
    });
  });

  it('builds a localised string from elements and text nodes', async () => {
    const tab = await openExtensionPage('about.html');
    const rendered = await cdp.evaluate(tab.sessionId, `(async () => {
      const { gsUtils } = await import('./js/gsUtils.js');
      const el = document.createElement('p');
      el.textContent = 'replaced';
      gsUtils.setLocalisedContent(el, 'a <i>b</i><br><form><input></form> <em>c <b>d</b></em>');
      return el.innerHTML;
    })()`);
    expect(rendered).toBe('a <i>b</i><br>&lt;form&gt;&lt;input&gt;&lt;/form&gt; <em>c <b>d</b></em>');
  });
});

describe('text from sessions and tabs', () => {
  it('shows a saved session name as text', async () => {
    const name = '<b id=probe>Saved</b> &amp; kept';
    const setup = await openExtensionPage('about.html', { background: true });
    await cdp.evaluate(setup.sessionId, `import('./js/gsIndexedDb.js').then(({ gsIndexedDb }) => gsIndexedDb.addToSavedSessions({
      sessionId: '_e2eSavedName', name: ${JSON.stringify(name)}, date: new Date().toISOString(),
      windows: [{ id: 1, tabs: [{ id: 1, url: 'https://example.com/', title: 'Example' }] }],
    })).then(() => true)`);

    const tab = await openExtensionPage('history.html');
    const shown = await waitFor('the saved session to be listed', () => cdp.evaluate(tab.sessionId, `(() => {
      const el = [...document.querySelectorAll('#historySessions .sessionLink')].find((link) => link.textContent.includes('Saved'));
      return el && { text: el.textContent, small: el.querySelectorAll('small').length, elements: el.children.length, probes: document.querySelectorAll('#probe').length };
    })()`));
    expect(shown.text.slice(0, name.length + 4)).toBe(`${name} \u00a0 (`);
    expect(shown).toMatchObject({ small: 1, elements: 1, probes: 0 });
  });

  it('shows a tab group title as text on the debug page', async () => {
    const title = '<b id=probe>Group</b>';
    const page = await openPage();
    const setup = await openExtensionPage('about.html', { background: true });
    await cdp.evaluate(setup.sessionId, `(async () => {
      const [tab] = await chrome.tabs.query({ url: ${JSON.stringify(server.url('page.html'))} });
      const groupId = await chrome.tabs.group({ tabIds: [tab.id] });
      await chrome.tabGroups.update(groupId, { title: ${JSON.stringify(title)} });
      return true;
    })()`);

    const tab = await openExtensionPage('debug.html');
    const shown = await waitFor('the grouped tab to be listed', () => cdp.evaluate(tab.sessionId, `(() => {
      const group = [...document.querySelectorAll('#gsProfilerBody .group')].find((el) => el.textContent.includes('Group'));
      return group && { text: group.textContent, elements: group.children.length, probes: document.querySelectorAll('#probe').length };
    })()`), { timeout: 15000 });
    expect(shown).toEqual({ text: title, elements: 0, probes: 0 });
    await cdp.evaluate(setup.sessionId, `chrome.tabs.query({ url: ${JSON.stringify(server.url('page.html'))} }).then((tabs) => chrome.tabs.ungroup(tabs.map(({ id }) => id))).then(() => true)`);
    expect(page).toBeTruthy();
  });
});

describe('the Session Manager view, when the page gets focus back', () => {
  const ROWS = 120;
  const rowUrl = (id, n) => server.url(`page.html?${id}=${n}`);
  const seeded = [];

  const tabsOf = (id, count) => Array.from({ length: count }, (_, n) => ({ id: n + 1, url: rowUrl(id, n), title: `Row ${n}` }));

  // A saved session with one window of tabs, each at its own fixture url. Saved sessions
  // are listed in the order they were first saved.
  async function seedSession(id, count = ROWS) {
    const setup = await openExtensionPage('about.html', { background: true });
    await cdp.evaluate(setup.sessionId, `import('./js/gsIndexedDb.js').then(({ gsIndexedDb }) => gsIndexedDb.addToSavedSessions({
      sessionId: ${JSON.stringify(id)}, name: ${JSON.stringify(`View ${id}`)}, date: new Date().toISOString(),
      windows: [{ id: 1, tabs: ${JSON.stringify(tabsOf(id, count))} }],
    })).then(() => true)`);
    seeded.push({ id, setup });
  }

  afterEach(async () => {
    const done = seeded.splice(0);
    for (const { id, setup } of done) {
      await cdp.evaluate(setup.sessionId, `import('./js/gsIndexedDb.js')
        .then(({ gsIndexedDb }) => gsIndexedDb.removeSessionFromHistory(${JSON.stringify(id)})).then(() => true)`).catch(() => {});
    }
  });

  const header = (id) => `[...document.querySelectorAll('.sessionContainer')].find((el) => el.dataset.sessionId === ${JSON.stringify(id)})`;
  const row = (id, n) => `document.querySelector(${JSON.stringify(`.tabContainer[data-url="${rowUrl(id, n)}"]`)})`;

  // Opens the Session Manager, expands the sessions and puts row 60 of the last one 100px
  // under the top.
  async function openExpanded(...ids) {
    const id = ids.at(-1);
    const tab = await openExtensionPage('history.html');
    for (const each of ids) {
      await waitFor('the seeded session to be listed', () => cdp.evaluate(tab.sessionId, `!!${header(each)}`));
      await cdp.evaluate(tab.sessionId, `${header(each)}.querySelector('.sessionLink').click(), true`);
      await waitFor('the seeded session to be expanded', () => cdp.evaluate(tab.sessionId,
        `${header(each)}.querySelectorAll('.tabContainer').length > 0`));
    }
    await waitFor('the last session to be expanded', () => cdp.evaluate(tab.sessionId,
      `${header(id)}.querySelectorAll('.tabContainer').length === ${ROWS}`));
    const before = await cdp.evaluate(tab.sessionId, `(() => {
      const target = ${row(id, 60)};
      window.scrollTo({ top: window.scrollY + target.getBoundingClientRect().top - 100, behavior: 'instant' });
      ${header(id)}.e2eBeforeFocus = true;
      return { top: target.getBoundingClientRect().top, scrollY: window.scrollY };
    })()`);
    // the browser may stop half a pixel short of the offset asked for
    expect(Math.abs(before.top - 100)).toBeLessThanOrEqual(1);
    expect(before.scrollY).toBeGreaterThan(500);
    return tab;
  }

  // What the page shows once the redraw that followed the focus has replaced the header.
  const VIEW = (id) => `(() => {
    const el = ${header(id)};
    if (!el || el.e2eBeforeFocus) return null;
    const ids = [...document.querySelectorAll('.sessionContainer')].map((container) => container.dataset.sessionId);
    const highlighted = [...document.querySelectorAll('.tabContainer.lastOpened')];
    return {
      rows: el.querySelectorAll('.tabContainer').length,
      top: Math.round(${row(id, 60)}?.getBoundingClientRect().top ?? NaN),
      highlighted: highlighted.map((container) => container.dataset.url),
      ariaCurrent: highlighted.map((container) => container.querySelector('a.historyLink')?.getAttribute('aria-current')),
      headers: ids.filter((sessionId) => sessionId === ${JSON.stringify(id)}).length,
      duplicates: ids.length - new Set(ids).size,
    };
  })()`;

  it('keeps the sessions expanded, the scroll anchored and the opened row highlighted', async () => {
    const above = '_e2eView580above';
    const id = '_e2eView580';
    await seedSession(above, 10);
    await seedSession(id);
    const tab = await openExpanded(above, id);

    // a real click: the row opens its page in a new foreground tab
    const opened = rowUrl(id, 62);
    await cdp.click(tab.sessionId, `.tabContainer[data-url="${opened}"] a.historyLink`);
    const target = await waitFor('the row to open in a new tab', async () => (await cdp.targets())
      .find(({ type, url }) => type === 'page' && url === opened));
    openTabs.push({ targetId: target.targetId });

    // meanwhile the session listed above gets 20 more tabs, which push the rows below down
    await cdp.evaluate(tab.sessionId, `import('./js/gsIndexedDb.js').then(async ({ gsIndexedDb }) => {
      const session = await gsIndexedDb.fetchSessionBySessionId(${JSON.stringify(above)});
      session.windows[0].tabs = ${JSON.stringify(tabsOf(above, 30))};
      await gsIndexedDb.updateSession(session);
      return true;
    })`);

    // back to the Session Manager, the browser's way and the page's way
    await cdp.activate({ targetId: target.targetId });
    await cdp.activate(tab);
    await cdp.evaluate(tab.sessionId, 'window.dispatchEvent(new Event("focus")), true');

    const expected = { rows: ROWS, highlighted: [opened], ariaCurrent: ['true'], headers: 1, duplicates: 0 };
    const view = await waitFor('the redrawn view', () => cdp.evaluate(tab.sessionId, VIEW(id)));
    expect(view).toMatchObject(expected);
    expect(Math.abs(view.top - 100)).toBeLessThanOrEqual(3);
    expect(await cdp.evaluate(tab.sessionId, `${header(above)}.querySelectorAll('.tabContainer').length`)).toBe(30);

    // a focus the browser delivers late redraws again, to the same view
    await new Promise((resolve) => setTimeout(resolve, 1000));
    const settled = await cdp.evaluate(tab.sessionId, VIEW(id));
    expect(settled).toMatchObject(expected);
    expect(Math.abs(settled.top - 100)).toBeLessThanOrEqual(3);
  });

  it('follows a session collapsed while the redraw is under way', async () => {
    const id = '_e2eView580toggle';
    await seedSession(id);
    const tab = await openExpanded(id);

    // hold the redraw where it expands the session again, after it read what was expanded
    await cdp.evaluate(tab.sessionId, `import('./js/gsIndexedDb.js').then(({ gsIndexedDb }) => {
      const original = gsIndexedDb.fetchSessionBySessionId;
      const probe = globalThis.e2eExpand = { calls: 0, restore: () => { gsIndexedDb.fetchSessionBySessionId = original; } };
      gsIndexedDb.fetchSessionBySessionId = async function(...args) {
        if (args[0] !== ${JSON.stringify(id)}) return original.apply(this, args);
        probe.calls++;
        await new Promise((resolve) => setTimeout(resolve, 600));
        return original.apply(this, args);
      };
      return true;
    })`);
    try {
      await cdp.evaluate(tab.sessionId, 'window.dispatchEvent(new Event("focus")), true');
      await waitFor('the redraw to expand the session again', () => cdp.evaluate(tab.sessionId, 'e2eExpand.calls > 0'));

      // the user collapses it on the page still shown
      await cdp.evaluate(tab.sessionId, `${header(id)}.querySelector('.sessionLink').click(), true`);

      await waitFor('the redrawn header', () => cdp.evaluate(tab.sessionId, `!!${header(id)} && !${header(id)}.e2eBeforeFocus`));
      await new Promise((resolve) => setTimeout(resolve, 1500));
      const seen = await cdp.evaluate(tab.sessionId, `({
        rows: ${header(id)}.querySelectorAll('.tabContainer').length,
        icon: ${header(id)}.querySelector('.sessionIcon').getAttribute('data-icon'),
      })`);
      expect(seen).toEqual({ rows: 0, icon: 'square-plus' });
    }
    finally {
      await cdp.evaluate(tab.sessionId, 'e2eExpand.restore(), true').catch(() => {});
    }
  });

  // The first expansion of the redraw reads the session, then is held: for a while, or for good.
  const holdFirstExpansion = (tab, id, ms) => cdp.evaluate(tab.sessionId, `import('./js/gsIndexedDb.js').then(({ gsIndexedDb }) => {
    const original = gsIndexedDb.fetchSessionBySessionId;
    const probe = globalThis.e2eExpand = { calls: 0, restore: () => { gsIndexedDb.fetchSessionBySessionId = original; } };
    gsIndexedDb.fetchSessionBySessionId = async function(...args) {
      if (args[0] !== ${JSON.stringify(id)} || probe.calls++) return original.apply(this, args);
      const session = await original.apply(this, args);
      await new Promise((resolve) => { if (${ms}) setTimeout(resolve, ${ms}); });
      return session;
    };
    return true;
  })`);

  it('does not bring back a tab deleted while the redraw is under way', async () => {
    const id = '_e2eView580remove';
    await seedSession(id);
    const tab = await openExpanded(id);
    const thrown = cdp.exceptions().length;

    await holdFirstExpansion(tab, id, 800);
    try {
      await cdp.evaluate(tab.sessionId, 'window.dispatchEvent(new Event("focus")), true');
      await waitFor('the redraw to read the session', () => cdp.evaluate(tab.sessionId, 'e2eExpand.calls > 0'));
      await cdp.evaluate(tab.sessionId, `${row(id, 5)}.querySelector('.removeLink').click(), true`);
      await new Promise((resolve) => setTimeout(resolve, 2500));

      expect(await cdp.evaluate(tab.sessionId, `({
        deleted: !!${row(id, 5)},
        rows: ${header(id)}.querySelectorAll('.tabContainer').length,
      })`)).toEqual({ deleted: false, rows: ROWS - 1 });
      expect(cdp.exceptions().slice(thrown)).toEqual([]);
    }
    finally {
      await cdp.evaluate(tab.sessionId, 'e2eExpand.restore(), true').catch(() => {});
    }
  });

  it('still redraws when a session never finishes expanding', async () => {
    const id = '_e2eView580stuck';
    await seedSession(id);
    const tab = await openExpanded(id);

    await holdFirstExpansion(tab, id, 0);
    try {
      await cdp.evaluate(tab.sessionId, 'window.dispatchEvent(new Event("focus")), true');
      await waitFor('the redrawn header', () => cdp.evaluate(tab.sessionId,
        `!!${header(id)} && !${header(id)}.e2eBeforeFocus`), { timeout: 15000 });
    }
    finally {
      await cdp.evaluate(tab.sessionId, 'e2eExpand.restore(), true').catch(() => {});
    }
  });

  it('drops an expanded session deleted before the focus, without an error', async () => {
    const id = '_e2eView580gone';
    await seedSession(id);
    const tab = await openExpanded(id);
    const thrownBefore = cdp.exceptions().length;

    await cdp.evaluate(tab.sessionId, `import('./js/gsIndexedDb.js')
      .then(({ gsIndexedDb }) => gsIndexedDb.removeSessionFromHistory(${JSON.stringify(id)})).then(() => true)`);
    await cdp.evaluate(tab.sessionId, 'window.dispatchEvent(new Event("focus")), true');

    await waitFor('the deleted session to be gone', () => cdp.evaluate(tab.sessionId, `!${header(id)}`));
    await new Promise((resolve) => setTimeout(resolve, 500));
    const view = await cdp.evaluate(tab.sessionId, `(() => {
      const ids = [...document.querySelectorAll('.sessionContainer')].map((container) => container.dataset.sessionId);
      return {
        gone: !${header(id)} && !${row(id, 60)},
        listed: ids.length > 0,
        duplicates: ids.length - new Set(ids).size,
        inRange: window.scrollY <= document.documentElement.scrollHeight - window.innerHeight,
      };
    })()`);
    expect(view).toEqual({ gone: true, listed: true, duplicates: 0, inRange: true });
    expect(cdp.exceptions().slice(thrownBefore)).toEqual([]);
  });

  // A click on "Back to top" in a window without the focus also brings the focus, so the
  // redraw ends while the page is still scrolling up.
  it('does not stop Back to top when the click brings the focus too', async () => {
    const id = '_e2eView580top';
    await seedSession(id);
    const tab = await openExpanded(id);

    await cdp.evaluate(tab.sessionId, `(() => {
      window.dispatchEvent(new Event("focus"));
      document.getElementById("backToTop").click();
      return true;
    })()`);
    await waitFor('the redraw to end', () => cdp.evaluate(tab.sessionId, `!!${header(id)} && !${header(id)}.e2eBeforeFocus`));
    await waitFor('the page to reach the top', () => cdp.evaluate(tab.sessionId, 'window.scrollY === 0'), { timeout: 5000 });
  });

  // The end of a redraw looks for tabs suspended by another suspender. A tab that is still
  // opening has no url yet, and must neither break that scan nor hide the tabs after it.
  it('counts the tabs of another suspender past a tab that is still opening', async () => {
    const GREAT_SUSPENDER = 'klbibkeccnjlkjkiokjodocebajanakg';
    const tab = await openExtensionPage('history.html');
    const thrownBefore = cdp.exceptions().length;

    const opening = server.url('page.html?unanswered');
    await openTab(opening, { background: true });
    await openTab(`chrome-extension://${GREAT_SUSPENDER}/suspended.html`, { background: true });
    await waitFor('the opening tab to come first, with no url', () => cdp.evaluate(worker, `chrome.tabs.query({}).then((tabs) => {
      const at = tabs.findIndex(({ url, pendingUrl }) => !url && pendingUrl === ${JSON.stringify(opening)});
      return at !== -1 && tabs.findIndex(({ url }) => url?.includes(${JSON.stringify(GREAT_SUSPENDER)})) > at;
    })`));

    await cdp.evaluate(tab.sessionId, 'window.dispatchEvent(new Event("focus")), true');
    await waitFor('the other suspender\'s tab to be counted', () => cdp.evaluate(tab.sessionId,
      'document.getElementById("migrateFromName").textContent === "The Great Suspender: 1 tabs"'));
    expect(cdp.exceptions().slice(thrownBefore)).toEqual([]);
  });

  it('runs overlapping redraws one after the other, and once more for all that came during one', async () => {
    const id = '_e2eView580overlap';
    await seedSession(id);
    const tab = await openExtensionPage('history.html');
    await waitFor('the seeded session to be listed', () => cdp.evaluate(tab.sessionId, `!!${header(id)}`));

    // every redraw reads the saved sessions once: count the reads, and how many overlap
    await cdp.evaluate(tab.sessionId, `import('./js/gsIndexedDb.js').then(({ gsIndexedDb }) => {
      const original = gsIndexedDb.fetchSavedSessions;
      const probe = globalThis.e2eReads = { calls: 0, active: 0, max: 0, restore: () => { gsIndexedDb.fetchSavedSessions = original; } };
      gsIndexedDb.fetchSavedSessions = async function(...args) {
        probe.calls++;
        probe.active++;
        probe.max = Math.max(probe.max, probe.active);
        try {
          await new Promise((resolve) => setTimeout(resolve, 300));
          return await original.apply(this, args);
        }
        finally {
          probe.active--;
        }
      };
      return true;
    })`);
    try {
      // whatever the page load started is over first
      await new Promise((resolve) => setTimeout(resolve, 1000));
      await waitFor('the redraws of the page load to end', () => cdp.evaluate(tab.sessionId, 'e2eReads.active === 0'));
      await cdp.evaluate(tab.sessionId, 'Object.assign(e2eReads, { calls: 0, max: 0 }), true');

      await cdp.evaluate(tab.sessionId, '[1, 2, 3].forEach(() => window.dispatchEvent(new Event("focus"))), true');
      await new Promise((resolve) => setTimeout(resolve, 1500));
      await waitFor('the redraws to end', () => cdp.evaluate(tab.sessionId, 'e2eReads.active === 0'));

      const seen = await cdp.evaluate(tab.sessionId, `(() => {
        const ids = [...document.querySelectorAll('.sessionContainer')].map((container) => container.dataset.sessionId);
        return {
          calls: e2eReads.calls, max: e2eReads.max,
          headers: ids.filter((sessionId) => sessionId === ${JSON.stringify(id)}).length,
          duplicates: ids.length - new Set(ids).size,
        };
      })()`);
      expect(seen).toEqual({ calls: 2, max: 1, headers: 1, duplicates: 0 });
    }
    finally {
      await cdp.evaluate(tab.sessionId, 'e2eReads.restore(), true').catch(() => {});
    }
  });
});

describe('the stores that keep one row per url', () => {
  // Run inside an extension page, against the module the package ships and the browser's
  // own IndexedDB: when a transaction commits, and what an abort rolls back, is the
  // browser's to say. Each case writes under urls of its own.
  const STORES_IN_PAGE = `
    const { gsIndexedDb } = await import('/js/gsIndexedDb.js');
    const db = await gsIndexedDb.getDb();
    const stores = {
      previews: {
        name: gsIndexedDb.DB_PREVIEWS,
        field: 'img',
        write: (url, value) => gsIndexedDb.addPreviewImage(url, value),
        read: (url) => gsIndexedDb.fetchPreviewImage(url),
      },
      tabInfo: {
        name: gsIndexedDb.DB_SUSPENDED_TABINFO,
        field: 'title',
        write: (url, value) => gsIndexedDb.addSuspendedTabInfo({ url, title: value }),
        read: (url) => gsIndexedDb.fetchTabInfo(url),
      },
      faviconMeta: {
        name: gsIndexedDb.DB_FAVICON_META,
        field: 'favIconUrl',
        write: (url, value) => gsIndexedDb.addFaviconMeta(url, { favIconUrl: value }),
        read: (url) => gsIndexedDb.fetchFaviconMeta(url),
      },
    };
    const { name, field, write } = stores[key];
    // a row as an earlier version left it, written past the module
    const seed = (url, value) => db.add(name, { url, [field]: value });
    // what is stored for the url, oldest first
    const stored = async (url) => (await db.getAllFromIndex(name, 'url', url)).map((row) => row[field]);
    // what the extension is given when it asks for the url
    const read = async (url) => (await stores[key].read(url))?.[field] ?? null;
  `;
  const STORES = ['previews', 'tabInfo', 'faviconMeta'];

  let urls = 0;
  const newUrl = () => `https://stores.e2e.invalid/${urls += 1}`;

  async function inStore(key, body) {
    const page = await openExtensionPage('about.html');
    return cdp.evaluate(page.sessionId, `(async () => {
      const key = ${JSON.stringify(key)};
      const { url, other } = ${JSON.stringify({ url: newUrl(), other: newUrl() })};
      ${STORES_IN_PAGE}
      ${body}
    })()`);
  }

  it.each(STORES)('keep a single row in %s, the last one, when a url is written ten times at once', async (key) => {
    const result = await inStore(key, `
      await seed(other, 'other');
      await Promise.all(Array.from({ length: 10 }, (_, n) => write(url, 'write ' + n)));
      return { stored: await stored(url), read: await read(url), other: await stored(other) };
    `);
    expect(result).toEqual({ stored: ['write 9'], read: 'write 9', other: ['other'] });
  });

  it.each(STORES)('read the newest of the duplicates left in %s, which the next write removes', async (key) => {
    const result = await inStore(key, `
      await seed(url, 'older');
      await seed(url, 'newer');
      await seed(other, 'other');
      const readBefore = await read(url);
      await write(url, 'fresh');
      return { readBefore, stored: await stored(url), read: await read(url), other: await stored(other) };
    `);
    expect(result).toEqual({ readBefore: 'newer', stored: ['fresh'], read: 'fresh', other: ['other'] });
  });

  // A function cannot be cloned, so add() throws where it is called, and that by itself
  // does not abort the transaction the deletes were issued in.
  it.each(STORES)('keep the row in %s when the one replacing it cannot be stored', async (key) => {
    const result = await inStore(key, `
      await write(url, 'kept');
      await write(url, () => {});
      return { stored: await stored(url), read: await read(url) };
    `);
    expect(result).toEqual({ stored: ['kept'], read: 'kept' });
  });

  // The root-hostname fallback of gsFavicon saves, for the page url, the row it read for
  // the root url (#549). That row carries the store's own id; written again with it, the
  // add() collides with the root url's row and the page url never gets a row of its own.
  it('store a favicon meta row read back for one url under another one', async () => {
    const result = await inStore('faviconMeta', `
      await write(url, 'root');
      const row = await gsIndexedDb.fetchFaviconMeta(url);
      await gsIndexedDb.addFaviconMeta(other, Object.assign({}, row));
      return { id: typeof row.id, stored: await stored(other), read: await read(other), root: await stored(url) };
    `);
    expect(result).toEqual({ id: 'number', stored: ['root'], read: 'root', root: ['root'] });
  });

  it('cache the favicon found through the root hostname under the page url too', async () => {
    const page = await openExtensionPage('about.html');
    const result = await cdp.evaluate(page.sessionId, `(async () => {
      const { gsIndexedDb } = await import('/js/gsIndexedDb.js');
      const { gsFavicon } = await import('/js/gsFavicon.js');
      const { gsUtils } = await import('/js/gsUtils.js');
      const db = await gsIndexedDb.getDb();
      // a favicon no default icon matches: white left half, black right half
      const canvas = document.createElement('canvas');
      canvas.width = canvas.height = 16;
      const context = canvas.getContext('2d');
      context.fillStyle = '#ffffff';
      context.fillRect(0, 0, 8, 16);
      context.fillStyle = '#000000';
      context.fillRect(8, 0, 8, 16);
      const meta = await gsFavicon.buildFaviconMeta(canvas.toDataURL('image/png'));
      const valid = await gsFavicon.isFaviconMetaValid(meta);

      // Chrome has no favicon for this host and the tab gives none, so the lookup for
      // the page falls back to the root url, which is cached.
      const pageUrl = 'https://favicon-fallback.e2e.invalid/watch?v=549';
      const rootKey = gsUtils.getRootUrl(gsUtils.getRootUrlNew(pageUrl), true, false);
      const pageKey = gsUtils.getRootUrl(pageUrl, true, false);
      await gsIndexedDb.addFaviconMeta(rootKey, Object.assign({}, meta));

      const [rootRow] = await db.getAllFromIndex(gsIndexedDb.DB_FAVICON_META, 'url', rootKey);
      const served = await gsFavicon.getFaviconMeta({ url: pageUrl });
      const rows = async (key) => (await db.getAllFromIndex(gsIndexedDb.DB_FAVICON_META, 'url', key))
        .map((row) => row.normalisedDataUrl === meta.normalisedDataUrl);
      return {
        valid,
        distinctKeys: rootKey !== pageKey,
        served: served.normalisedDataUrl === meta.normalisedDataUrl,
        // served from the root url's row, not from Chrome's own favicon for the page
        fromRoot: served.id === rootRow.id,
        page: await rows(pageKey),
        root: await rows(rootKey),
      };
    })()`);
    expect(result).toEqual({ valid: true, distinctKeys: true, served: true, fromRoot: true, page: [true], root: [true] });
  });

  // A query for no url at all matches every row: of the three writers, the one for
  // previews is the one that does not check its url before it gets here.
  it.each([
    ['undefined', 'undefined'],
    ['null', 'null'],
  ])('keep every preview when one is written or read for an url that is %s', async (_, missing) => {
    const result = await inStore('previews', `
      await write(url, 'one');
      await write(other, 'another');
      await write(${missing}, 'no url');
      return { stored: await stored(url), other: await stored(other), read: await read(${missing}) };
    `);
    expect(result).toEqual({ stored: ['one'], other: ['another'], read: null });
  });
});

// Uncaught exceptions the extension is known to throw today. Each entry is a defect waiting
// for its own fix: remove it here in the change that fixes it.
const KNOWN_EXCEPTIONS = [
  // Suspending a tab unqueues its pending tab check, whose promise is awaited, without a
  // catch, by the onActivated and onUpdated listeners in background.js.
  /Queued tab job cancelled externally/,
];

describe('the whole run', () => {
  it('cannot reach any host but the fixture server', async () => {
    const reach = (sessionId, url) => cdp.evaluate(sessionId, `
      fetch(${JSON.stringify(url)}, { mode: 'no-cors' }).then(() => 'reached', () => 'failed')
    `);
    // the news feed, which the extension's own policy lets the worker connect to
    expect(await reach(worker, 'https://kb.marvellouscode.works/blog/rss.xml')).toBe('failed');

    const tab = await openPage();
    expect(await reach(tab.sessionId, 'https://example.com/')).toBe('failed');
    expect(await reach(tab.sessionId, server.url('other.html'))).toBe('reached');
  });

  it('threw nothing new in the service worker or in the pages it touched', () => {
    const unexpected = cdp.exceptions().filter((thrown) => !KNOWN_EXCEPTIONS.some((known) => known.test(thrown)));
    expect(unexpected).toEqual([]);
  });
});
