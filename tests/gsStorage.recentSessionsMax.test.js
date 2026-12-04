import { beforeEach, describe, expect, it } from 'vitest';
import { gsStorage } from '../src/js/gsStorage.js';

// How many recent sessions are kept is user-tunable (#587), but never unbounded:
// each one holds a full tab list, and many of them slowed large profiles down (#338).
describe('recent sessions to keep setting (#587)', () => {
  beforeEach(async () => {
    // saveSettings() drops the in-memory settings cache; then nothing is stored at all.
    await gsStorage.saveSettings({});
    await chrome.storage.local.clear();
  });

  it('defaults to 5, the value that was hard-coded, within 1..20', () => {
    expect(gsStorage.RECENT_SESSIONS_MAX_DEFAULT).toBe(5);
    expect(gsStorage.RECENT_SESSIONS_MAX_MIN).toBe(1);
    expect(gsStorage.RECENT_SESSIONS_MAX_MAX).toBe(20);
    expect(gsStorage.getSettingsDefaults()[gsStorage.RECENT_SESSIONS_MAX]).toBe(5);
  });

  it('reads the default when nothing is stored', async () => {
    expect(await gsStorage.getRecentSessionsMax()).toBe(5);
  });

  it('reads the default for an existing install whose settings predate the key', async () => {
    await gsStorage.saveSettings({ [gsStorage.SUSPEND_TIME]: '60' });
    expect(await gsStorage.getRecentSessionsMax()).toBe(5);
  });

  it.each([1, 2, 5, 12, 20])('reads the in-range value %s as stored', async (value) => {
    await gsStorage.saveSettings({ [gsStorage.RECENT_SESSIONS_MAX]: value });
    expect(await gsStorage.getRecentSessionsMax()).toBe(value);
  });

  it.each([
    [0, 1],
    [-3, 1],
    [21, 20],
    [500, 20],
    [Number.MAX_SAFE_INTEGER, 20],
  ])('clamps the out-of-range value %s to %s', async (value, expected) => {
    await gsStorage.saveSettings({ [gsStorage.RECENT_SESSIONS_MAX]: value });
    expect(await gsStorage.getRecentSessionsMax()).toBe(expected);
  });

  it.each([
    ['a fraction', 7.5],
    ['NaN', Number.NaN],
    ['Infinity', Number.POSITIVE_INFINITY],
    ['a boolean', true],
    ['text', 'many'],
    ['an empty string', ''],
    ['a fractional string', '7.5'],
    ['an object', { value: 10 }],
  ])('falls back to the default for %s', async (_label, value) => {
    await gsStorage.saveSettings({ [gsStorage.RECENT_SESSIONS_MAX]: value });
    expect(await gsStorage.getRecentSessionsMax()).toBe(5);
  });

  it('accepts an integer string, as the Session Manager input yields one', async () => {
    await gsStorage.saveSettings({ [gsStorage.RECENT_SESSIONS_MAX]: ' 12 ' });
    expect(await gsStorage.getRecentSessionsMax()).toBe(12);
    expect(gsStorage.normalizeRecentSessionsMax('30')).toBe(20);
  });

  it('normalizes the same way without storage, for the Session Manager page', () => {
    expect(gsStorage.normalizeRecentSessionsMax(undefined)).toBe(5);
    expect(gsStorage.normalizeRecentSessionsMax(null)).toBe(5);
    expect(gsStorage.normalizeRecentSessionsMax(8)).toBe(8);
    expect(gsStorage.normalizeRecentSessionsMax(0)).toBe(1);
    expect(gsStorage.normalizeRecentSessionsMax(99)).toBe(20);
  });
});
