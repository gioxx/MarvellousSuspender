import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { EXTENSION_ID } from './setup/chrome-stub.js';
import { historyUtils } from '../src/js/historyUtils.js';

const OLD_ID = 'ponmlkjihgfedcbaponmlkjihgfedcba';
const suspendedBy = (id) => `chrome-extension://${id}/suspended.html#ttl=Page&pos=0&uri=https://example.com/`;

describe('historyUtils.migrateTabs', () => {
  let original;

  beforeEach(() => {
    original = { query: chrome.tabs.query, update: chrome.tabs.update };
    chrome.tabs.update = vi.fn();
    vi.stubGlobal('document', { getElementById: () => null });
  });

  afterEach(() => {
    Object.assign(chrome.tabs, original);
    vi.unstubAllGlobals();
  });

  const migrate = (tabs) => {
    chrome.tabs.query = vi.fn((_query, callback) => callback(tabs));
    historyUtils.migrateTabs(OLD_ID);
  };

  it('moves the tabs suspended by the given extension, and no other', () => {
    migrate([
      { id: 1, url: 'https://example.com/' },
      { id: 2, url: suspendedBy(OLD_ID) },
      { id: 3, url: suspendedBy(EXTENSION_ID) },
    ]);
    expect(chrome.tabs.update.mock.calls).toEqual([[2, { url: suspendedBy(EXTENSION_ID) }]]);
  });

  // A tab that is still opening has no url yet. It used to throw, and the tabs after it
  // stayed with the old extension.
  it.each([['an empty url', ''], ['no url', undefined]])('goes past a tab with %s', (_label, url) => {
    migrate([{ id: 1, url }, { id: 2, url: suspendedBy(OLD_ID) }]);
    expect(chrome.tabs.update.mock.calls).toEqual([[2, { url: suspendedBy(EXTENSION_ID) }]]);
  });
});
