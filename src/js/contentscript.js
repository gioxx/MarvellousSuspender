
(function() {
  'use strict';

  let isFormListenerInitialised = false;
  let isReceivingFormInput = false;
  let isIgnoreForms = false;
  let tempWhitelist = false;

  // A keydown that leaves the field as it was: a shortcut (Ctrl/Cmd+C, Cmd+1) or any key in a
  // read-only field (#346). Paste and cut do change it, and AltGr is reported as Ctrl+Alt.
  // Rich text editors bind many more (Ctrl+B, Ctrl+Shift+7), so there only copy, select all
  // and the tab-switching digits are taken as harmless.
  function leavesFieldUnchanged(event) {
    const { keyCode, target } = event;
    if (target.readOnly === true) return true;
    if (!event.metaKey && (!event.ctrlKey || event.altKey)) return false;
    if (target.isContentEditable) {
      const isDigit = keyCode <= 57;
      return !event.altKey && !event.shiftKey && (keyCode === 67 || keyCode === 65 || isDigit);
    }
    return keyCode !== 86 && keyCode !== 88;
  }

  function formInputListener(event) {
    if (!isReceivingFormInput && !tempWhitelist) {
      if (event.keyCode >= 48 && event.keyCode <= 90 && event.target.tagName && !leavesFieldUnchanged(event)) {
        if (
          event.target.tagName.toUpperCase() === 'INPUT' ||
          event.target.tagName.toUpperCase() === 'TEXTAREA' ||
          event.target.tagName.toUpperCase() === 'FORM' ||
          event.target.isContentEditable === true ||
          event.target.type === 'application/pdf'
        ) {
          isReceivingFormInput = true;
          if (!isBackgroundConnectable()) {
            return false;
          }
          chrome.runtime.sendMessage(buildReportTabStatePayload());
        }
      }
    }
  }

  function initFormInputListener() {
    if (isFormListenerInitialised) {
      return;
    }
    window.addEventListener('keydown', formInputListener);
    isFormListenerInitialised = true;
  }

  function init() {
    //listen for background events

    chrome.runtime.onMessage.addListener(( request, sender, sendResponse ) => {
      if (request.hasOwnProperty('action')) {
        if (request.action === 'requestInfo') {
          sendResponse(buildReportTabStatePayload());
          return false;
        }
      }

      if (request.hasOwnProperty('scrollPos')) {
        // 'top' is an explicit "force scroll to 0" signal, distinct from '' / '0' which mean
        // "no saved position, leave the page wherever navigation put it" (e.g. a #fragment
        // in the URL scrolling to its anchor) — without the distinction, disabling scroll
        // restore couldn't actually override that native anchor scroll.
        if (request.scrollPos === 'top') {
          document.body.scrollTop = 0;
          document.documentElement.scrollTop = 0;
        }
        else if (request.scrollPos !== '' && request.scrollPos !== '0') {
          document.body.scrollTop = request.scrollPos;
          document.documentElement.scrollTop = request.scrollPos;
        }
      }

      if (request.hasOwnProperty('ignoreForms')) {
        isIgnoreForms = request.ignoreForms;
        if (isIgnoreForms) {
          initFormInputListener();
        }
        isReceivingFormInput = isReceivingFormInput && isIgnoreForms;
      }

      if (request.hasOwnProperty('tempWhitelist')) {
        if (isReceivingFormInput && !request.tempWhitelist) {
          isReceivingFormInput = false;
        }
        tempWhitelist = request.tempWhitelist;
      }

      sendResponse(buildReportTabStatePayload());
      return false;
    });
  }

  function waitForRuntimeReady(retries) {
    retries = retries || 0;
    return new Promise((resolve) => resolve(chrome.runtime)).then((chromeRuntime) => {
      if (chromeRuntime) {
        return Promise.resolve();
      }
      if (retries > 3) {
        return Promise.reject('Failed waiting for chrome.runtime');
      }
      retries += 1;
      return new Promise(resolve => setTimeout(resolve, 500)).then(() =>
        waitForRuntimeReady(retries)
      );
    });
  }

  function isBackgroundConnectable() {
    try {
      var port = chrome.runtime.connect();
      if (port) {
        port.disconnect();
        return true;
      }
      return false;
    } catch (e) {
      return false;
    }
  }

  function buildReportTabStatePayload() {
    return {
      action: 'reportTabState',
      status:
        isIgnoreForms && isReceivingFormInput
          ? 'formInput'
          : tempWhitelist
            ? 'tempWhitelist'
            : 'normal',
      scrollPos:
        (document.documentElement || document.body || {}).scrollTop || 0,
    };
  }

  waitForRuntimeReady()
    .then(init)
    .catch(e => {
      // eslint-disable-next-line no-console
      console.error(e);
      setTimeout(() => {
        init();
      }, 200);
    });
})();
