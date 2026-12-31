import  { gsChrome }              from './gsChrome.js';
import  { gsIndexedDb }           from './gsIndexedDb.js';
import  { gsMessages }            from './gsMessages.js';
import  { gsPrecapture }          from './gsPrecapture.js';
import  { gsSession }             from './gsSession.js';
import  { gsStorage }             from './gsStorage.js';
import  { gsTabCheckManager }     from './gsTabCheckManager.js';
import  { gsTabDiscardManager }   from './gsTabDiscardManager.js';
import  { gsTabQueue }            from './gsTabQueue.js';
import  { gsUtils }               from './gsUtils.js';
import  { tgs }                   from './tgs.js';

export const gsTabSuspendManager = (function() {

  const DEFAULT_CONCURRENT_SUSPENSIONS = 3;
  const DEFAULT_SUSPENSION_TIMEOUT = 60 * 1000;
  // How long a job queued with waitForLoad waits for the page. Without a limit of its own, a
  // page that never finishes loading would hold its caller until the queue's overall deadline,
  // five minutes at best (#598).
  const LOAD_WAIT_LIMIT = 30 * 1000;
  const PREVIEW_RENDER_TIMEOUT = 20 * 1000;
  const PREVIEW_RENDER_TIMEOUT_HIGH_QUALITY = 45 * 1000;

  const QUEUE_ID = 'suspensionQueue';

  let   _suspensionQueue;
  const INIT_RESOLVERS = [];
  // The requests that have not entered the queue yet: unqueueTabForSuspension() cancels one by
  // taking it out, as the queue knows nothing of it so far (#633).
  const _requestsBeforeQueue = new Set();
  // Tracks, per tab id, which job's executionProps a preview-generation request is
  // currently in flight for, keyed by a per-request token rather than the tab id alone.
  // handlePreviewImageResponse() is reached from a chrome.runtime message sent by the
  // injected content script (background.js's 'savePreviewData' case) as well as two
  // internal error callbacks below, none of which carry any reference to the specific
  // queue job the request belongs to -- only the tab id, echoed back through the
  // message/callback. A tab-id-only map is not enough: if job A registers here and then
  // gets superseded by job B for the same tab (both requesting a preview) before A's late
  // response arrives, B's own request would overwrite A's entry, so by the time A's
  // response shows up the "expected" props it's compared against are already B's --
  // trivially matching and letting A's stale screenshot resolve B's job instead of being
  // dropped as stale (Codex review round 2, PR #502; the earlier map-only fix from round 7
  // closed the tabDetails-identity gap but not this one, since the correlation itself was
  // what got clobbered by the overwrite). _previewRequestSeq gives every request its own
  // token that a later request for the same tab id can't collide with.
  const _pendingPreviewExecutionPropsByTabId = new Map();
  let   _previewRequestSeq = 0;

  // handlePreviewImageResponse() is the only thing that ever deletes a
  // _pendingPreviewExecutionPropsByTabId entry -- a job that never produces a response
  // (the renderer hangs until the queue's own jobTimeout forces handleSuspensionException's
  // EXCEPTION_TIMEOUT path, or the tab gets unqueued externally, e.g. on close, while a
  // preview is still in flight) left its entry, holding executionProps and its resolveFn
  // closure, in the map for the rest of the service worker's lifetime (Codex review round
  // 3, PR #502). Called from every other path that can conclude such a job, identity-
  // checked the same way the response handler is so it never removes a newer job's entry.
  function _clearPendingPreview(tabId, executionProps) {
    const pending = _pendingPreviewExecutionPropsByTabId.get(tabId);
    if (pending && pending.executionProps === executionProps) {
      clearTimeout(pending.renderTimeoutTimer);
      _pendingPreviewExecutionPropsByTabId.delete(tabId);
    }
  }

  function initAsPromised() {
    gsUtils.log('gsTabSuspendManager initAsPromised', _suspensionQueue);
    return new Promise(async (resolve) => {
      const screenCaptureMode   = await gsStorage.getOption(gsStorage.SCREEN_CAPTURE);
      const forceScreenCapture  = await gsStorage.getOption(gsStorage.SCREEN_CAPTURE_FORCE);
      // TODO: This should probably update when the screen capture mode changes
      const concurrentSuspensions = screenCaptureMode === '0' ? 5 : DEFAULT_CONCURRENT_SUSPENSIONS;
      const suspensionTimeout = forceScreenCapture ? 5 * 60 * 1000 : DEFAULT_SUSPENSION_TIMEOUT;
      const queueProps = {
        concurrentExecutors: concurrentSuspensions,
        jobTimeout: suspensionTimeout,
        executorFn: performSuspension,
        exceptionFn: handleSuspensionException,
      };
      // A later init (a capture setting changed) updates the one queue in place, as
      // gsTabCheckManager does: a replaced queue would keep running jobs that nothing
      // could see or cancel any more (#546).
      // An update the queue refuses throws, and a throw here would leave init unsettled:
      // the queue keeps the properties it had.
      if (_suspensionQueue) {
        try {
          _suspensionQueue.setQueueProperties(queueProps);
        }
        catch (error) {
          gsUtils.error(QUEUE_ID, 'Could not update the queue properties', error);
        }
      }
      else {
        _suspensionQueue = gsTabQueue.init(QUEUE_ID, queueProps);
      }
      gsUtils.log(QUEUE_ID, 'init successful');

      let resolveFn;
      while ((resolveFn = INIT_RESOLVERS.pop())) {
        resolveFn();
      }

      resolve();
    });
  }

  /** @returns { Promise<void> } */
  async function queueInitialized() {
    return new Promise((resolve) => {
      if (_suspensionQueue) { resolve(); return; }  // resolve immediately if the queue exists
      INIT_RESOLVERS.push(resolve);     // otherwise, push our resolve function into a queue that will be processed after initialization
    });
  }

  function queueTabForSuspension(tab, forceLevel, options) {
    queueTabForSuspensionAsPromise(tab, forceLevel, options).catch(e => {
      gsUtils.log(tab.id, QUEUE_ID, e);
    });
  }

  async function queueTabForSuspensionAsPromise(tab, forceLevel, options = {}) {
    if (typeof tab === 'undefined') return Promise.resolve();

    const request = { tabId: tab.id };
    _requestsBeforeQueue.add(request);
    let isEligible;
    let isStillRequested;
    try {
      await queueInitialized();
      if (!_suspensionQueue) {
        gsUtils.warning(tab.id, QUEUE_ID, 'queueTabForSuspensionAsPromise', 'Queue not initialized.  This should never fire.');
        return;
      }
      isEligible = await checkTabEligibilityForSuspension(tab, forceLevel);
    }
    finally {
      isStillRequested = _requestsBeforeQueue.delete(request);
    }
    if (!isStillRequested) {
      return Promise.reject('Queued tab job cancelled externally');
    }
    if (!isEligible) {
      gsUtils.log(tab.id, QUEUE_ID, 'checkTabEligibilityForSuspension', 'Tab not eligible for suspension');
      return Promise.resolve();
    }

    gsUtils.log(tab.id, QUEUE_ID, 'queueTabForSuspensionAsPromise');
    const queueProps = options.waitForLoad ? { forceLevel, waitForLoad: true } : { forceLevel };
    return _suspensionQueue.queueTabAsPromise(tab, queueProps);
  }

  function unqueueTabForSuspension(tab) {
    for (const request of _requestsBeforeQueue) {
      if (request.tabId === tab.id) _requestsBeforeQueue.delete(request);
    }
    if (!_suspensionQueue) {
      gsUtils.warning(tab.id, QUEUE_ID, 'unqueueTabForSuspension', 'Queue not initialized');
      return;
    }
    // Captured before unqueueTab() below removes the entry -- an external cancellation of
    // a running job rejects its deferredPromise directly, bypassing executionProps.resolveFn
    // (and therefore handleSuspensionException too), so a preview request it had in flight
    // would otherwise never get cleaned up (Codex review round 3, PR #502).
    const tabDetails = getQueuedTabDetails(tab);
    const removed = _suspensionQueue.unqueueTab(tab);
    if (removed) {
      if (tabDetails) {
        _clearPendingPreview(tab.id, tabDetails.executionProps);
      }
      gsUtils.log(tab.id, QUEUE_ID, 'unqueueTabForSuspension', 'Removed tab from suspension queue');
    }
  }

  // Whether the job is still the current one of its queue for this tab. Every await of the
  // flow is a window for the job to be unqueued (the tab focused, an unsuspend-all) or
  // superseded by a newer job for the same tab; a job that is not current any more must
  // not store or navigate anything, its promise having been settled by whoever removed it.
  // A job the timeout handler has claimed is not the executor's any more: the two must
  // not both suspend the tab (#546).
  function isCurrentJob(tab, executionProps) {
    return isQueuedJob(tab, executionProps) && !executionProps.claimedByTimeout;
  }

  function isQueuedJob(tab, executionProps) {
    return getQueuedTabDetails(tab)?.executionProps === executionProps;
  }

  // The live tab, read from chrome, when it is still on `expectedUrl` and still eligible at
  // `forceLevel`; null otherwise, the reason logged. The one judgement every path makes
  // before it stores a preview or suspends (#546).
  async function liveTabIfStillSuspendable(tab, expectedUrl, forceLevel) {
    const liveTab = await liveTabIfStillOnUrl(tab, expectedUrl);
    return liveTab && await isStillEligible(liveTab, forceLevel) ? liveTab : null;
  }

  // The cheap half of that judgement: the live tab, when it is still on `expectedUrl`.
  async function liveTabIfStillOnUrl(tab, expectedUrl) {
    const liveTab = await gsChrome.tabsGet(tab.id);
    return isStillOnUrl(tab, liveTab, expectedUrl) ? liveTab : null;
  }

  function isStillOnUrl(tab, liveTab, expectedUrl) {
    if (!liveTab || liveTab.url !== expectedUrl) {
      gsUtils.log(tab.id, QUEUE_ID, 'Tab gone or navigated since it was queued. Ignoring.');
      return false;
    }
    return true;
  }

  async function isStillEligible(liveTab, forceLevel) {
    if (!await checkTabEligibilityForSuspension(liveTab, forceLevel)) {
      gsUtils.log(liveTab.id, QUEUE_ID, 'Tab is no longer eligible for suspension.');
      return false;
    }
    return true;
  }

  async function performSuspension(tab, executionProps, resolve, reject, requeue,) {
    const isStillCurrent = () => isCurrentJob(tab, executionProps);
    const isClaimed = () => executionProps.claimedByTimeout === true;
    // A job the timeout handler has claimed is the handler's to settle. An executor that
    // resumes after the claim and finds the job not its own any more must not resolve or
    // requeue it: the job would leave the queue, and the handler, finding it gone, would
    // drop the suspension it was forcing (#546).
    const unlessClaimed = (settle) => (...args) => {
      if (executionProps.claimedByTimeout) {
        gsUtils.log(tab.id, QUEUE_ID, 'Job claimed by the timeout handler. Leaving it to the handler.');
        return;
      }
      settle(...args);
    };
    resolve = unlessClaimed(resolve);
    requeue = unlessClaimed(requeue);

    if (executionProps.refetchTab || gsUtils.isSuspendedTab(tab)) {
      gsUtils.log(tab.id, QUEUE_ID, 'Tab refetch required. Getting updated tab..');
      const _tab = await gsChrome.tabsGet(tab.id);
      if (!_tab) {
        gsUtils.log(tab.id, QUEUE_ID, 'Could not find tab with id. Will ignore suspension request');
        resolve(false);
        return;
      }
      tab = _tab;
    }
    if (gsUtils.isSuspendedTab(tab)) {
      if (!executionProps.refetchTab) {
        gsUtils.log(tab.id, QUEUE_ID, 'Tab is already suspended. Will check again in 3 seconds');
        requeue(3000, { refetchTab: true });
      }
      else {
        gsUtils.log(tab.id, QUEUE_ID, 'Tab still suspended after 3 seconds. Will ignore tab suspension request');
        resolve(false);
      }
      return;
    }

    // The url the job works on, before any YouTube timestamp: pre-captures are keyed on it,
    // and the live tab is compared with it before a preview is stored or the tab suspended,
    // by this executor and by the timeout handler alike (#546). Not a suspended page's url,
    // which no job is about; but a loading tab's, which the early suspension below uses.
    executionProps.precaptureUrl = tab.url;

    // If tab is in loading state, try to suspend early if possible
    // Note: doing so will bypass a few checks below. Namely:
    // - Any temporary pause flag that has been set up on the tab
    // - It may lose any scrollPos value
    // Although if the tab is still loading then pause and scroll pos should
    // not be set?
    // Do not bypass loading state if screen capture is required, unless the suspension
    // was explicitly requested: a page that never finishes loading never yields a usable
    // capture either.
    let screenCaptureMode = await gsStorage.getOption(gsStorage.SCREEN_CAPTURE);
    const screenCaptureMethod = await gsStorage.getOption(gsStorage.SCREEN_CAPTURE_METHOD);
    // "Discard in place of suspend" turns every suspension capture-free, so it is read
    // before the loading-state block: a loading tab discarded in place of a suspension
    // takes the same fast path as one with screen capture off, except when the caller
    // explicitly opted into waiting for the load.
    const discardInPlaceOfSuspend = await gsStorage.getOption(gsStorage.DISCARD_IN_PLACE_OF_SUSPEND);
    executionProps.discardInPlaceOfSuspend = discardInPlaceOfSuspend;
    if (discardInPlaceOfSuspend) {
      screenCaptureMode = '0';
    }
    if (tab.status === 'loading') {
      const savedTabInfo = await gsIndexedDb.fetchTabInfo(tab.url);
      if (!isStillCurrent()) {
        return;
      }
      let title = savedTabInfo?.title;
      // An explicit suspension request must not wait for a page that may never finish
      // loading, whatever the capture mode. Callers that just opened or reloaded the tab
      // themselves opt out via waitForLoad so Chrome still fetches the favicon and preview,
      // for as long as LOAD_WAIT_LIMIT allows.
      // Use the live tab snapshot when no earlier suspension saved a title, and persist it for history.
      executionProps.loadWaitEnd ??= Date.now() + LOAD_WAIT_LIMIT;
      const waitForLoad = executionProps.waitForLoad && Date.now() < executionProps.loadWaitEnd;
      const explicitRequest = executionProps.forceLevel === 1 && !waitForLoad;
      if (explicitRequest && !title && !discardInPlaceOfSuspend) {
        title = tab.title || tab.url;
        await saveSuspendData({ ...tab, title });
      }
      if (!waitForLoad && (title || discardInPlaceOfSuspend) && (explicitRequest || screenCaptureMode === '0')) {
        const liveTab = await liveTabIfStillSuspendable(tab, executionProps.precaptureUrl, executionProps.forceLevel);
        if (!isStillCurrent()) {
          return;
        }
        if (!liveTab) {
          resolve(false);
          return;
        }
        const suspendedUrl = gsUtils.generateSuspendedUrl(
          tab.url,
          title,
          0,
        );
        gsUtils.log(tab.id, QUEUE_ID, 'Interrupting tab loading to resuspend tab');
        const success = await executeTabSuspension(liveTab, suspendedUrl, isStillCurrent, discardInPlaceOfSuspend, isClaimed);
        resolve(success);
      }
      else {
        requeue(3000, { refetchTab: true });
      }
      return;
    }

    let tabInfo = await getContentScriptTabInfo(tab);
    if (!isStillCurrent()) {
      gsUtils.log(tab.id, QUEUE_ID, 'Suspension cancelled while asking the content script. Ignoring.');
      return;
    }

    // If tabInfo is null this is usually due to tab loading, being discarded or 'parked' on chrome restart
    // Never reload the tab to get a screen capture. If the capture script can't run the tab is suspended without one
    if (tabInfo !== null && tabInfo !== undefined && (typeof tabInfo !== 'object' || Array.isArray(tabInfo))) {
      gsUtils.warning(tab.id, QUEUE_ID, 'Unexpected content script answer', tabInfo);
      tabInfo = null;
    }
    tabInfo = tabInfo ?? {
      status: 'unknown',
      scrollPos: '0',
    };

    const isEligible = await checkContentScriptEligibilityForSuspension(tabInfo.status, executionProps.forceLevel, tab.url);
    if (!isEligible) {
      gsUtils.log(tab.id, QUEUE_ID, `Content script status of ${ tabInfo.status } not eligible for suspension. Removing tab from suspensionQueue.`,);
      resolve(false);
      return;
    }

    if (discardInPlaceOfSuspend) {
      // A discarded tab keeps its url: no timestamp to fetch, no tab info to save.
      // executeTabSuspension() does the discard (#546).
      const success = await executeTabSuspension(tab, undefined, isStillCurrent, true, isClaimed);
      resolve(success);
      return;
    }

    // Temporarily change tab.url to append youtube timestamp
    const timestampedUrl = await generateUrlWithYouTubeTimestamp(tab);
    if (!isStillCurrent()) {
      gsUtils.log(tab.id, QUEUE_ID, 'Suspension cancelled while fetching the YouTube timestamp. Ignoring.');
      return;
    }
    // NOTE: This does not actually change the tab url, just the current tab object
    tab.url = timestampedUrl;
    await saveSuspendData(tab);

    const suspendedUrl = gsUtils.generateSuspendedUrl(tab.url, tab.title, tabInfo.scrollPos,);
    executionProps.suspendedUrl = suspendedUrl;

    if (screenCaptureMode === '0') {
      const success = await executeTabSuspension(tab, suspendedUrl, isStillCurrent, false);
      resolve(success);
      return;
    }

    // captureVisibleTab can only ever see the viewport, so 'entire page' goes to the renderer first
    const nativeFirst = screenCaptureMethod === 'native' || (screenCaptureMethod === 'auto' && screenCaptureMode === '1');
    if (nativeFirst) {
      executionProps.nativeCaptureTried = true;
      const previewUrl = await gsPrecapture.captureVisibleTab(tab)
        ?? await gsPrecapture.take(tab.id, executionProps.precaptureUrl);
      // The capture above awaits, so this job could have been unqueued (a focus/unsuspend-all
      // racing the native capture) while it was in flight.
      if (!isStillCurrent()) {
        gsUtils.log(tab.id, QUEUE_ID, 'Suspension cancelled while awaiting native capture. Ignoring.',);
        return;
      }
      if (previewUrl || screenCaptureMethod === 'native') {
        // Forced 'native' mode treats a null previewUrl as acceptable (no preview, still
        // suspend), which also swallows the specific case of captureVisibleTab() rejecting a
        // stale-page capture on navigation -- re-check the tab is still on the page suspendedUrl
        // was generated for, and still eligible (the queued snapshot's audible/pinned/groupId
        // fields are as stale as its url), before using it. Settle the job on a refusal: an
        // unsettled promise leaves the queue timeout armed, and handleSuspensionException()
        // would later force the suspension this check just refused.
        if (!await liveTabIfStillSuspendable(tab, executionProps.precaptureUrl, executionProps.forceLevel)) {
          resolve(false);
          return;
        }
        // tabsGet() and the eligibility check above both await too, and an unsuspend-all
        // racing either of them still passes eligibility for e.g. a force-level-1 job even
        // though the job was removed.
        if (!isStillCurrent()) {
          gsUtils.log(tab.id, QUEUE_ID, 'Suspension cancelled before native suspension. Ignoring.',);
          return;
        }
        // The preview is stored only now, once the live tab has been found on the page it was
        // taken for and still eligible: a capture of a page the tab has left is dropped (#546).
        if (previewUrl) {
          await gsIndexedDb.addPreviewImage(tab.url, previewUrl);
          if (!isStillCurrent()) {
            gsUtils.log(tab.id, QUEUE_ID, 'Suspension cancelled while saving native preview. Ignoring.',);
            return;
          }
        }
        const success = await executeTabSuspension(tab, suspendedUrl, isStillCurrent, false);
        resolve(success);
        return;
      }
    }

    // Saving the tab info awaited: a job cancelled there must not inject the renderer or
    // leave a preview request behind (#546).
    if (!isStillCurrent()) {
      gsUtils.log(tab.id, QUEUE_ID, 'Suspension cancelled before requesting the preview. Ignoring.',);
      return;
    }

    // Hack. Save handle to resolve function so we can call it later
    executionProps.resolveFn = resolve;
    const previewToken = ++_previewRequestSeq;
    _pendingPreviewExecutionPropsByTabId.set(tab.id, { token: previewToken, executionProps });
    requestGeneratePreviewImage(tab, previewToken); // async
    gsUtils.log(tab.id, QUEUE_ID, 'Preview generation script started successfully.',);
    // handlePreviewImageResponse is called on the 'savePreviewData' message response
    // this will refetch the queued tabDetails and call executionProps.resolveFn(true)
  }

  async function handlePreviewImageResponse(tab, previewUrl, errorMsg, previewToken) {
    const pending = _pendingPreviewExecutionPropsByTabId.get(tab.id);
    // Token, not just tab id: a later preview request for the same tab (job B, superseding
    // job A) overwrites this map entry with its own token/executionProps, so a late
    // response arriving for A after that overwrite must not be mistaken for B's just
    // because it's now the only entry present for this tab id.
    if (!pending || pending.token !== previewToken) {
      gsUtils.log(tab.id, QUEUE_ID, 'Preview response is for a superseded suspension job. Ignoring.',);
      return;
    }
    clearTimeout(pending.renderTimeoutTimer);
    _pendingPreviewExecutionPropsByTabId.delete(tab.id);
    const executionProps = pending.executionProps;

    // Identity, not just presence: belt-and-suspenders alongside the token check above --
    // a late preview response whose job has since been cancelled, or superseded (a
    // different executionProps object now occupies this tab id's slot), must not be
    // applied to, or resolve, anything.
    const isStillCurrent = () => isCurrentJob(tab, executionProps);
    if (!isStillCurrent()) {
      gsUtils.log(tab.id, QUEUE_ID, 'Preview response is for a cancelled or superseded suspension job. Ignoring.',);
      return;
    }
    // Eligibility is judged on the live tab, below, not on `tab`: for a real response it is
    // the sender's tab, but for a render timeout or an injection error it is the executor's
    // snapshot, as stale as the job is old (#546).

    // Temporarily change tab.url with that from the generated suspended url
    // This is because for youtube tabs we manually change the url to persist timestamp
    const timestampedUrl = gsUtils.getOriginalUrl(
      executionProps.suspendedUrl,
    );
    // NOTE: This does not actually change the tab url, just the current tab object
    tab.url = timestampedUrl;

    if (!previewUrl) {
      gsUtils.warning(tab.id, QUEUE_ID, 'savePreviewData reported an error: ', errorMsg,);
      const screenCaptureMethod = await gsStorage.getOption(gsStorage.SCREEN_CAPTURE_METHOD);
      if (screenCaptureMethod === 'auto' && !executionProps.nativeCaptureTried) {
        // A tab gone or navigated is not captured only to have the capture dropped. Only
        // the url is looked at here: the full judgement runs once, after the capture. The
        // option read above awaited.
        if (!isStillCurrent()) {
          gsUtils.log(tab.id, QUEUE_ID, 'Suspension cancelled while reading the capture method. Ignoring.',);
          return;
        }
        if (!await liveTabIfStillOnUrl(tab, executionProps.precaptureUrl)) {
          executionProps.resolveFn(false);
          return;
        }
        if (!isStillCurrent()) {
          gsUtils.log(tab.id, QUEUE_ID, 'Suspension cancelled while reading the live tab before the fallback capture. Ignoring.',);
          return;
        }
        previewUrl = await gsPrecapture.captureVisibleTab(tab)
          ?? await gsPrecapture.take(tab.id, executionProps.precaptureUrl);
        // This fallback capture awaits too: the identity, url and eligibility checks below
        // come right after it, with no await in between, and cover it.
      }
    }
    // One comprehensive check right before the preview is stored and the tab suspended,
    // unconditionally, rather than another narrow one scoped to whichever branch was just
    // taken: identity (an unsuspend-all racing any of the awaits above), url (a navigation
    // during the renderer's own round trip, or during the fallback capture), and eligibility
    // (the tab becoming audible/pinned/grouped during any of those same awaits).
    if (!isStillCurrent()) {
      gsUtils.log(tab.id, QUEUE_ID, 'Suspension cancelled just before suspension. Ignoring.',);
      return;
    }
    if (!await liveTabIfStillSuspendable(tab, executionProps.precaptureUrl, executionProps.forceLevel)) {
      executionProps.resolveFn(false);
      return;
    }
    // checkTabEligibilityForSuspension() awaits too -- the identity check above it doesn't
    // cover a cancellation landing inside that specific await.
    if (!isStillCurrent()) {
      gsUtils.log(tab.id, QUEUE_ID, 'Suspension cancelled during the eligibility check. Ignoring.',);
      return;
    }
    // The preview is stored only now, once the live tab has been found on the page it was
    // taken for and still eligible (#546).
    if (previewUrl) {
      await gsIndexedDb.addPreviewImage(tab.url, previewUrl);
      // This save awaits too: an unsuspend-all racing it can still remove the queue entry
      // checked above and leave execution here able to fall through regardless.
      if (!isStillCurrent()) {
        gsUtils.log(tab.id, QUEUE_ID, 'Suspension cancelled while saving preview. Ignoring.',);
        return;
      }
    }

    // The renderer path is only taken when the executor decided not to discard (#546).
    const success = await executeTabSuspension(
      tab,
      executionProps.suspendedUrl,
      isStillCurrent,
      false,
    );
    executionProps.resolveFn(success);
  }

  function isSuspensionInProgress(tab) {
    return getQueuedTabDetails(tab)?.status === _suspensionQueue?.STATUS_IN_PROGRESS;
  }

  function getQueuedTabDetails(tab) {
    if (!_suspensionQueue) {
      gsUtils.warning(tab.id, QUEUE_ID, 'getQueuedTabDetails', 'Queue not initialized.  This should never fire.');
      return;
    }
    return _suspensionQueue.getQueuedTabDetails(tab);
  }

  // Whether the live tab is the suspended page of the url a job worked on, or is navigating
  // to it: a navigation not yet committed shows as the pending url.
  function isSuspendedFor(liveTab, expectedUrl, suspendedUrl) {
    return [liveTab.url, liveTab.pendingUrl].some((url) => gsUtils.isSuspendedUrl(url) &&
      (url === suspendedUrl || gsUtils.getOriginalUrl(url) === expectedUrl));
  }

  async function handleSuspensionException(tab, executionProps, exceptionType, resolve, reject, requeue) {
    if (!_suspensionQueue) {
      gsUtils.warning(tab.id, QUEUE_ID, 'handleSuspensionException', 'Queue not initialized.  This should never fire.');
      resolve(false);
      return;
    }
    // This job is concluding here rather than via handlePreviewImageResponse() -- if it
    // had a preview request in flight (only true once performSuspension() got as far as
    // setting executionProps.resolveFn), that request's own eventual response, if it ever
    // arrives, must find nothing to act on rather than resolving a job that's already
    // settled.
    _clearPendingPreview(tab.id, executionProps);
    if (exceptionType === _suspensionQueue.EXCEPTION_TIMEOUT) {
      gsUtils.log(tab.id, QUEUE_ID, `Tab took more than ${ _suspensionQueue.getQueueProperties().jobTimeout }ms to suspend. Will force suspension.`);
      // The job has hung for a while: the tab as queued is stale. Suspend the live tab, and
      // only if it is still the page the job was queued for and still eligible at the job's
      // force level (#546). precaptureUrl is the url before any YouTube timestamp.
      // Claimed before the first await: an executor still running (a capture outliving the
      // timeout) sees the claim at its next check and stops, so one of the two suspends.
      // The job stays the queue's until this handler settles it, so a cancellation during
      // the awaits below is still seen.
      executionProps.claimedByTimeout = true;
      const isStillCurrent = () => isQueuedJob(tab, executionProps);
      const expectedUrl = executionProps.precaptureUrl ?? tab.url;
      const liveTab = await gsChrome.tabsGet(tab.id);
      // The executor may have navigated already, with only chrome's answer late: a tab on
      // this job's suspended url is suspended, and that is a success.
      if (liveTab && isSuspendedFor(liveTab, expectedUrl, executionProps.suspendedUrl)) {
        gsUtils.log(tab.id, QUEUE_ID, 'Tab already on its suspended url at the timeout.');
        resolve(true);
        return;
      }
      // Any other pending url is a navigation the user started: the tab is leaving the page.
      if (liveTab?.pendingUrl && liveTab.pendingUrl !== expectedUrl) {
        gsUtils.log(tab.id, QUEUE_ID, 'Tab navigating away at the timeout. Ignoring.');
        resolve(false);
        return;
      }
      if (!isStillOnUrl(tab, liveTab, expectedUrl) || !await isStillEligible(liveTab, executionProps.forceLevel)) {
        resolve(false);
        return;
      }
      if (!isStillCurrent()) {
        gsUtils.log(tab.id, QUEUE_ID, 'Suspension cancelled while reading the live tab. Ignoring.');
        return;
      }
      // The executor's discard decision, when it got that far: read again here, a discard
      // that saved no tab info could become a suspension (#546).
      const success = await executeTabSuspension(
        liveTab, executionProps.suspendedUrl, isStillCurrent, executionProps.discardInPlaceOfSuspend,
      );
      resolve(success);
    }
    else if (executionProps.claimedByTimeout) {
      // The executor failed after the timeout handler claimed the job: the handler settles it.
      gsUtils.warning(tab.id, QUEUE_ID, `Executor failed after the timeout claimed the job: ${exceptionType}`);
    }
    else {
      gsUtils.warning(tab.id, QUEUE_ID, `Failed to suspend tab: ${exceptionType}`);
      resolve(false);
    }
  }

  // isStillCurrent: a cheap (synchronous, no await) cancellation check run immediately
  // before the discard or the actual tabsUpdate() call -- this function's own awaits
  // (settings read, timer clear, session-state write) are themselves an unsuspend-all race
  // window none of the caller-side checks can cover, since they all run before it, not after
  // its internal awaits. Every path of the suspension flow passes one; the default is for
  // callers outside it.
  // discardInPlaceOfSuspend: the decision of a caller that has read the option already, so
  // that the two reads cannot disagree (#546); read here when it is not given.
  // isClaimed: whether the timeout handler has claimed the job, which then owns the tab.
  function executeTabSuspension(tab, suspendedUrl, isStillCurrent = () => true, discardInPlaceOfSuspend, isClaimed = () => false) {
    return new Promise(async (resolve) => {
      // Remove any existing queued tab checks (this can happen if we try to suspend
      // a tab immediately after it gains focus)
      gsTabCheckManager.unqueueTabCheck(tab);

      // If we want tabs to be discarded instead of suspending them
      discardInPlaceOfSuspend ??= await gsStorage.getOption(gsStorage.DISCARD_IN_PLACE_OF_SUSPEND);
      if (discardInPlaceOfSuspend) {
        // Before the alarm is cleared: a job cancelled here must leave the tab's auto-suspend
        // timer alone, since nothing would set it again.
        if (!isStillCurrent()) {
          gsUtils.log(tab.id, 'Suspension cancelled just before clearing the alarm for the discard. Ignoring.');
          resolve(false);
          return;
        }
        await tgs.clearAutoSuspendTimerForTabId(tab.id);
        // The clear awaits too: a job cancelled during it gets its alarm back (#546).
        // The alarm is set from the live tab: the queued snapshot may be of a tab closed
        // or made active since. A job the timeout handler claimed meanwhile is not
        // cancelled: the handler owns the tab, and the alarm is left to it.
        if (!isStillCurrent()) {
          gsUtils.log(tab.id, 'Suspension cancelled while clearing the alarm for the discard. Ignoring.');
          const liveTab = isClaimed() ? null : await gsChrome.tabsGet(tab.id);
          if (liveTab) {
            await tgs.resetAutoSuspendTimerForTab(liveTab);
          }
          resolve(false);
          return;
        }
        gsTabDiscardManager.queueTabForDiscard(tab);
        resolve(true);
        return;
      }

      if (gsUtils.isSuspendedTab(tab, true)) {
        gsUtils.log(tab.id, 'Tab already suspended');
        resolve(false);
        return;
      }

      if (!suspendedUrl) {
        gsUtils.log(tab.id, 'executionProps.suspendedUrl not set!');
        suspendedUrl = gsUtils.generateSuspendedUrl(tab.url, tab.title, 0);
      }

      gsUtils.log(tab.id, 'Suspending tab');
      await tgs.setTabStatePropForTabId(tab.id, tgs.STATE_INITIALISE_SUSPENDED_TAB, true);
      if (!isStillCurrent()) {
        gsUtils.log(tab.id, 'Suspension cancelled just before tabsUpdate. Ignoring.');
        resolve(false);
        return;
      }
      gsChrome.tabsUpdate(tab.id, { url: suspendedUrl }).then(updatedTab => {
        resolve(updatedTab !== null);
      });
    });
  }

  // forceLevel indicates which users preferences to respect when attempting to suspend the tab
  // 1: Suspend if at all possible
  // 2: Respect whitelist, temporary whitelist, form input, pinned tabs, audible preferences, and exclude current active tab
  // 3: Same as above (2), plus also respect internet connectivity, running on battery, and time to suspend=never preferences.
  async function checkTabEligibilityForSuspension(tab, forceLevel) {
    // gsUtils.log(tab.id, 'gsTabSuspendManager', 'checkTabEligibilityForSuspension', forceLevel);
    if (forceLevel >= 1) {
      // if (gsUtils.isSuspendedTab(tab, true) || gsUtils.isSpecialTab(tab)) {
      // actually allow suspended tabs to attempt suspension in case they are
      // in the process of being reloaded and we have changed our mind and
      // want to suspend them again.
      // isSpecialTab()'s isBlockedFileTab() check reads gsSession's cached file-access
      // state synchronously; refresh it first so a long-lived background worker started
      // before the user enabled file access doesn't keep rejecting file:// tabs as
      // special after a freshly opened popup would already show them as suspendable
      // (Codex review, #514).
      if (gsUtils.isFileTab(tab)) {
        await gsSession.ensureFileUrlsStateReady();
      }
      if (gsUtils.isSpecialTab(tab)) {
        return false;
      }
    }
    if (forceLevel >= 2) {
      if (await gsUtils.isProtectedActiveTab(tab)) {
        return false;
      }
      // Tabs on the "always suspend" list bypass the whitelist/pinned/audible protections
      // below (#103), but still respect the active-tab check above.
      if (!(await gsUtils.checkAlwaysSuspendList(tab.url))) {
        if (
          (await gsUtils.checkWhiteList(tab.url)) ||
          (await gsUtils.isProtectedPinnedTab(tab)) ||
          (await gsUtils.isProtectedAudibleTab(tab)) ||
          (await gsUtils.isProtectedAppWindowTab(tab)) ||
          (await gsUtils.isProtectedGroupedTab(tab)) ||
          (await gsUtils.isProtectedTabGroupTab(tab))
        ) {
          return false;
        }
      }
    }
    if (forceLevel >= 3) {
      if (await gsStorage.getOption(gsStorage.IGNORE_WHEN_OFFLINE) && !navigator.onLine) {
        return false;
      }
      if (await gsStorage.getOption(gsStorage.IGNORE_WHEN_CHARGING) && await tgs.isCharging()) {
        return false;
      }
      // Mirrors the effective-timeout logic in tgs.js's resetAutoSuspendTimerForTab():
      // a battery-specific timeout (#252) can be "on" (non-'0') while the normal
      // timeout is "Never" ('0') — the UI hides the normal-timeout-only options in
      // that state but doesn't clear their stored value, so a stale '0' here must not
      // reject a suspension that was legitimately scheduled off the battery timeout.
      let effectiveSuspendTime = await gsStorage.getOption(gsStorage.SUSPEND_TIME);
      if ((await tgs.isCharging()) === false) {
        const suspendTimeOnBattery = await gsStorage.getOption(gsStorage.SUSPEND_TIME_ON_BATTERY);
        if (suspendTimeOnBattery !== '') {
          effectiveSuspendTime = suspendTimeOnBattery;
        }
      }
      if (effectiveSuspendTime === '0') {
        return false;
      }
    }
    return true;
  }

  async function checkContentScriptEligibilityForSuspension(contentScriptStatus, forceLevel, url) {
    if (forceLevel >= 2 && contentScriptStatus === gsUtils.STATUS_TEMPWHITELIST) {
      // An explicit per-tab pause is a deliberate action, the "always suspend" list does not override it.
      return false;
    }
    if (forceLevel >= 2 && contentScriptStatus === gsUtils.STATUS_FORMINPUT) {
      if (await gsUtils.checkAlwaysSuspendList(url)) {
        return true;
      }
      return false;
    }
    return true;
  }

  function getContentScriptTabInfo(tab) {
    return new Promise(resolve => {
      gsMessages.sendRequestInfoToContentScript(tab.id, (error, tabInfo) => {
        // TODO: Should we wait here for the tab to load? Doesn't seem to matter..
        if (error) {
          gsUtils.warning(tab.id, QUEUE_ID, 'Failed to get content script info', error,);
          // continue here but will lose information about scroll position,
          // temp whitelist, and form input
        }
        resolve(tabInfo);
      });
    });
  }

  // A watch page of www.youtube.com itself, not any url that happens to contain one (#546).
  function isYouTubeWatchUrl(url) {
    try {
      const parsed = new URL(url);
      return parsed.origin === 'https://www.youtube.com' && parsed.pathname === '/watch';
    }
    catch {
      return false;
    }
  }

  async function generateUrlWithYouTubeTimestamp(tab) {
    if (!isYouTubeWatchUrl(tab.url)) {
      return tab.url;
    }

    const addYouTubeTimestamp = await gsStorage.getOption(gsStorage.ADD_YOUTUBE_TIMESTAMP);
    if (!addYouTubeTimestamp) {
      return tab.url;
    }

    return new Promise(resolve => {
      gsMessages.executeCodeOnTab(
        tab.id,
        [], // args for injection
        () => { // code to execute
          const videoEl = document.querySelector('video.video-stream.html5-main-video');
          const timestamp = videoEl ? videoEl.currentTime >> 0 : 0;
          return timestamp;
        },
        (error, response) => {  // callback
          if (error) {
            gsUtils.warning(tab.id, QUEUE_ID, 'Failed to fetch YouTube timestamp', error,);
          }
          if (!response) {
            resolve(tab.url);
            return;
          }

          const timestamp = response;
          const youTubeUrl = new URL(tab.url);
          youTubeUrl.searchParams.set('t', `${timestamp}s`);
          resolve(youTubeUrl.href);
        },
      );
    });
  }

  async function saveSuspendData(tab) {
    const tabProperties = {
      date: new Date(),
      title: tab.title,
      url: tab.url,
      favIconUrl: tab.favIconUrl,
      pinned: tab.pinned,
      index: tab.index,
      windowId: tab.windowId,
    };
    await gsIndexedDb.addSuspendedTabInfo(tabProperties);

    // gsFavicon can't be loaded here since there's no DOM access yet
    // const faviconMeta = await gsFavicon.buildFaviconMetaFromChrome( tab.url );
    // if (faviconMeta) {
    //   await gsFavicon.saveFaviconMetaToCache(tab.url, faviconMeta);
    // }
  }

  async function requestGeneratePreviewImage(tab, previewToken) {
    const screenCaptureMode   = await gsStorage.getOption(gsStorage.SCREEN_CAPTURE);
    const forceScreenCapture  = await gsStorage.getOption(gsStorage.SCREEN_CAPTURE_FORCE);
    // Both reads awaited: a request whose job was cancelled, superseded or claimed by the
    // timeout handler meanwhile arms nothing and injects nothing (#546).
    const pending = _pendingPreviewExecutionPropsByTabId.get(tab.id);
    if (pending?.token !== previewToken || !isCurrentJob(tab, pending.executionProps)) {
      gsUtils.log(tab.id, QUEUE_ID, 'Suspension cancelled while reading the capture options. Ignoring.',);
      return;
    }
    const screenCaptureLib = 'js/snapdom.js';
    gsUtils.log(tab.id, QUEUE_ID, `Injecting ${screenCaptureLib} into content script`,);

    // Timed from here rather than inside the page: a hidden tab's timers are delayed while
    // its main thread is busy rendering, so an in-page deadline fires late or not at all.
    // If the page answers first this call is dropped as stale by the token check.
    const renderTimeout = forceScreenCapture ? PREVIEW_RENDER_TIMEOUT_HIGH_QUALITY : PREVIEW_RENDER_TIMEOUT;
    const renderTimeoutTimer = setTimeout(() => {
      handlePreviewImageResponse(tab, null, `Preview render timed out after ${renderTimeout}ms`, previewToken); // async. unhandled promise.
    }, renderTimeout);
    // The map entry, checked above, is this request's: a normal response can clearTimeout
    // this instead of it always running to term.
    pending.renderTimeoutTimer = renderTimeoutTimer;

    gsMessages.executeScriptOnTab(tab.id, screenCaptureLib, error => {
      if (error) {
        handlePreviewImageResponse(tab, null, 'Failed to executeScriptOnTab', previewToken); // async. unhandled promise.
        return;
      }
      gsMessages.executeCodeOnTab(
        tab.id,
        [screenCaptureMode, forceScreenCapture, previewToken],  // args for injection
        async (mode, force, token) => { // code to inject


          // NOTE: This function below is run within the content script scope
          // Therefore it must be self contained and not refer to any external functions
          // such as references to gsUtils etc.
          // @TODO: Can we move this function into the main content script?

          const MAX_CANVAS_HEIGHT = force ? 10000 : 5000;
          const IMAGE_TYPE = 'image/webp';
          const IMAGE_QUALITY = force ? 0.92 : 0.5;

          // 'viewport' clips to what is on screen at the current scroll position
          let clip = 'viewport';
          if (mode === '2') {
            const height = Math.max(
              window.innerHeight,
              document.body.scrollHeight,
              document.body.offsetHeight,
              document.documentElement.clientHeight,
              document.documentElement.scrollHeight,
              document.documentElement.offsetHeight,
            );
            // cap the max height otherwise it fails to convert to a data url
            clip = { x: 0, y: 0, width: document.body.clientWidth, height: Math.min(height, MAX_CANVAS_HEIGHT) };
          }

          const generateCanvas = () => {
            return globalThis.snapdom.toCanvas(document.body, {
              clip,
              scale: 1,
              embedFonts: false,
            });
          };

          const isCanvasVisible = canvas => {
            const ctx       = canvas.getContext('2d');
            const imageData = ctx.getImageData(0, 0, canvas.width, canvas.height);
            for (let i = 0; i < imageData.data.length; i += 4) {
              const isTransparent = imageData.data[i + 3] === 0;
              const isWhite =
                imageData.data[i] === 255 &&
                imageData.data[i + 1] === 255 &&
                imageData.data[i + 2] === 255;
              if (!isTransparent && !isWhite) {
                return true;
              }
            }
            return false;
          };

          const generateDataUrl = canvas => {
            let dataUrl = canvas.toDataURL(IMAGE_TYPE, IMAGE_QUALITY);
            if (!dataUrl || dataUrl === 'data:,') {
              dataUrl = canvas.toDataURL();
            }
            if (dataUrl === 'data:,') {
              dataUrl = null;
            }
            return dataUrl;
          };

          let dataUrl;
          let errorMsg;
          try {
            const canvas = await generateCanvas();
            if (!isCanvasVisible(canvas)) {
              errorMsg = 'Canvas contains no visible pixels';
            }
            else {
              dataUrl = generateDataUrl(canvas);
            }
          }
          catch (err) {
            errorMsg = err.message;
          }
          if (!dataUrl && !errorMsg) {
            errorMsg = 'Failed to generate dataUrl';
          }
          // console.log('saving previewData..');
          chrome.runtime.sendMessage({ action: 'savePreviewData', previewUrl: dataUrl, errorMsg, token, });


        },  // end code to inject
        (error) => {  // callback
          if (error) {
            handlePreviewImageResponse(tab, null, 'Failed to executeCodeOnTab: generatePreviewImgContentScript', previewToken); // async. unhandled promise.
            return;
          }
        },
      );
    });
  }


  return {
    initAsPromised,
    queueTabForSuspension,
    queueTabForSuspensionAsPromise,
    unqueueTabForSuspension,
    handlePreviewImageResponse,
    saveSuspendData,
    checkTabEligibilityForSuspension,
    executeTabSuspension,
    getQueuedTabDetails,
    isSuspensionInProgress,
  };
})();
