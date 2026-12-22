import { describe, it, expect } from 'vitest';
import { gsUtils } from '../src/js/gsUtils.js';

// Tab Health must not flag healthy grouped tabs that the browser merely unloaded (#551).

const suspended = gsUtils.generateSuspendedUrl('https://example.com/', 'Example', 0);
const tab = (extra = {}) => ({ groupId: 7, discarded: true, url: suspended, ...extra });

describe('gsUtils.isBrokenGroupedDiscardedTab', () => {
  it('flags a grouped, discarded, suspended tab before Chrome 150', () => {
    expect(gsUtils.isBrokenGroupedDiscardedTab(tab(), 149)).toBe(true);
  });

  it('does not flag it on Chrome 150+, where the browser bug is fixed', () => {
    expect(gsUtils.isBrokenGroupedDiscardedTab(tab(), 150)).toBe(false);
    expect(gsUtils.isBrokenGroupedDiscardedTab(tab(), 152)).toBe(false);
  });

  it('keeps the check on when the version is unknown', () => {
    expect(gsUtils.isBrokenGroupedDiscardedTab(tab(), false)).toBe(true);
  });

  it('ignores ungrouped, non-discarded or non-suspended tabs', () => {
    expect(gsUtils.isBrokenGroupedDiscardedTab(tab({ groupId: -1 }), 149)).toBe(false);
    expect(gsUtils.isBrokenGroupedDiscardedTab(tab({ discarded: false }), 149)).toBe(false);
    expect(gsUtils.isBrokenGroupedDiscardedTab(tab({ url: 'https://example.com/' }), 149)).toBe(false);
  });
});

describe('gsUtils.findSavedSuspendedUrls', () => {
  // Group ids change across a restart, so a group is recognised by its title and colour.
  const work     = { id: 7, title: 'Work', color: 'blue' };
  const groups   = { 7: work, 9: { id: 9, title: 'Fun', color: 'red' }, 11: { id: 11, title: '', color: 'grey' },
    13: { id: 13, title: 'Work', color: 'red' }, 15: { id: 15, title: 'Fun', color: 'blue' } };
  const newtab   = (id, windowId, index, groupId = 7) => ({ id, windowId, index, groupId, url: 'chrome://newtab/' });
  const sessions = [
    { sessionId: 'current', windows: [{ id: 1, tabs: [{ index: 1, groupId: 2, url: suspended }] }],
      tabGroups: [{ id: 2, title: 'Work', color: 'blue' }] },
    { sessionId: 'old',     windows: [
      { id: 50, tabs: [{ index: 0, groupId: -1, url: 'https://example.com/' }] },
      { id: 40, tabs: [{ index: 1, groupId: 3, url: suspended }, { index: 2, groupId: -1, url: suspended },
        { index: 3, groupId: 4, url: suspended }] },
    ], tabGroups: [{ id: 3, title: 'Work', color: 'blue' }, { id: 4, title: '', color: 'grey' }] },
  ];

  it('matches a New Tab page where a saved session had a suspended tab in the same group', () => {
    const urls = gsUtils.findSavedSuspendedUrls([newtab(10, 3, 1)], [3, 8], sessions, 'current', groups);
    expect([...urls]).toEqual([[10, suspended]]);
  });

  it('matches an untitled group by its colour', () => {
    const urls = gsUtils.findSavedSuspendedUrls([newtab(15, 3, 3, 11)], [3, 8], sessions, 'current', groups);
    expect([...urls]).toEqual([[15, suspended]]);
  });

  it('skips real New Tab pages: wrong index, wrong window rank, unsuspended or current-session tab', () => {
    const tabs = [newtab(11, 3, 4), newtab(12, 8, 1), newtab(13, 8, 0), newtab(14, 99, 1)];
    expect(gsUtils.findSavedSuspendedUrls(tabs, [3, 8], sessions, 'current', groups).size).toBe(0);
    expect(gsUtils.findSavedSuspendedUrls([newtab(10, 3, 1)], [3], sessions.slice(0, 1), 'current', groups).size).toBe(0);
  });

  // #565: position alone also matched a New Tab page the user opened in a group
  it('skips a real New Tab page in another group at a position that held a suspended tab', () => {
    const tabs = [newtab(20, 3, 1, 9), newtab(21, 3, 3, 7), newtab(25, 3, 1, 13), newtab(26, 3, 1, 15)];
    expect(gsUtils.findSavedSuspendedUrls(tabs, [3, 8], sessions, 'current', groups).size).toBe(0);
  });

  it('skips a real New Tab page where the saved suspended tab was not in a group', () => {
    expect(gsUtils.findSavedSuspendedUrls([newtab(22, 3, 2)], [3, 8], sessions, 'current', groups).size).toBe(0);
  });

  it('skips a New Tab page whose group is unknown, or whose saved group was not stored', () => {
    expect(gsUtils.findSavedSuspendedUrls([newtab(23, 3, 1, 42)], [3, 8], sessions, 'current', groups).size).toBe(0);
    const noGroups = sessions.map(({ tabGroups, ...s }) => s);
    expect(gsUtils.findSavedSuspendedUrls([newtab(24, 3, 1)], [3, 8], noGroups, 'current', groups).size).toBe(0);
    // two unknown groups are not the same group
    expect(gsUtils.findSavedSuspendedUrls([newtab(27, 3, 1, 42)], [3, 8], noGroups, 'current', groups).size).toBe(0);
  });
});
