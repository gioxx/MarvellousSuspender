import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { gsBackup } from '../src/js/gsBackup.js';
import { gsStorage } from '../src/js/gsStorage.js';

const HOUR = 60 * 60 * 1000;
let options;

beforeEach(() => {
  options = {
    [gsStorage.AUTO_BACKUP_ENABLED]: false,
    [gsStorage.BACKUP_NUDGE_OPTOUT]: false,
    [gsStorage.BACKUP_NUDGE_DISMISSED_UNTIL]: 0,
  };
  vi.spyOn(gsStorage, 'getOption').mockImplementation(async (key) => options[key]);
});

afterEach(() => {
  vi.restoreAllMocks();
});

// active: the Backup page offers the permanent opt-out. shown: popup banner and badge.
describe('the backup reminder (#543)', () => {
  it.each([
    ['never snoozed', {}, true, true],
    ['snoozed', { [gsStorage.BACKUP_NUDGE_DISMISSED_UNTIL]: Date.now() + HOUR }, true, false],
    ['past its snooze', { [gsStorage.BACKUP_NUDGE_DISMISSED_UNTIL]: Date.now() - HOUR }, true, true],
    ['turned off for good', { [gsStorage.BACKUP_NUDGE_OPTOUT]: true }, false, false],
    ['not needed, automatic backup being on', { [gsStorage.AUTO_BACKUP_ENABLED]: true }, false, false],
  ])('when %s', async (_label, stored, active, shown) => {
    Object.assign(options, stored);
    expect(await gsBackup.isBackupNudgeActive()).toBe(active);
    expect(await gsBackup.shouldShowBackupNudge()).toBe(shown);
  });
});
