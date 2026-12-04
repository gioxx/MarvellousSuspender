import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createChromeStub } from './setup/chrome-stub.js';

// What trimDbItems() deletes. There is no IndexedDB under Node, so getDb() returns a
// small in-memory stand-in with the calls the trim makes: getAllKeys() and a readwrite
// transaction whose store.delete() is recorded.

let originalChrome;
let gsIndexedDb;
let stores;
let deleted;

function fakeDb() {
  return {
    getAllKeys: async (tableName) => [...(stores[tableName] ?? [])],
    transaction: (tableName) => ({
      store: {
        delete: async (key) => {
          deleted[tableName] = [...(deleted[tableName] ?? []), key];
        },
      },
      done: Promise.resolve(),
    }),
  };
}

const range = (count) => Array.from({ length: count }, (_, index) => index + 1);

beforeEach(async () => {
  originalChrome = globalThis.chrome;
  vi.resetModules();
  globalThis.chrome = createChromeStub();
  ({ gsIndexedDb } = await import('../src/js/gsIndexedDb.js'));
  stores = {};
  deleted = {};
  vi.spyOn(gsIndexedDb, 'getDb').mockResolvedValue(fakeDb());
});

afterEach(() => {
  vi.restoreAllMocks();
  globalThis.chrome = originalChrome;
});

describe('trimDbItems recent sessions limit (#587)', () => {
  it('keeps 5 recent sessions when no limit is passed, as before', async () => {
    stores[gsIndexedDb.DB_CURRENT_SESSIONS] = range(8);

    await gsIndexedDb.trimDbItems();

    expect(deleted[gsIndexedDb.DB_CURRENT_SESSIONS]).toEqual([1, 2, 3]);
  });

  it('keeps the number it is given, deleting the oldest first', async () => {
    stores[gsIndexedDb.DB_CURRENT_SESSIONS] = range(25);

    await gsIndexedDb.trimDbItems(20);

    expect(deleted[gsIndexedDb.DB_CURRENT_SESSIONS]).toEqual([1, 2, 3, 4, 5]);
  });

  it('deletes nothing when there are no more sessions than the limit', async () => {
    stores[gsIndexedDb.DB_CURRENT_SESSIONS] = range(12);

    await gsIndexedDb.trimDbItems(12);

    expect(deleted[gsIndexedDb.DB_CURRENT_SESSIONS]).toBeUndefined();
  });

  it('applies a lowered limit to sessions kept under a higher one', async () => {
    stores[gsIndexedDb.DB_CURRENT_SESSIONS] = range(20);

    await gsIndexedDb.trimDbItems(1);

    expect(deleted[gsIndexedDb.DB_CURRENT_SESSIONS]).toEqual(range(19));
  });

  it('never touches saved sessions', async () => {
    stores[gsIndexedDb.DB_CURRENT_SESSIONS] = range(10);
    stores[gsIndexedDb.DB_SAVED_SESSIONS] = range(50);

    await gsIndexedDb.trimDbItems(2);

    expect(deleted[gsIndexedDb.DB_CURRENT_SESSIONS]).toEqual(range(8));
    expect(deleted[gsIndexedDb.DB_SAVED_SESSIONS]).toBeUndefined();
  });

  it('leaves the other stores on their own limits', async () => {
    stores[gsIndexedDb.DB_PREVIEWS] = range(1002);

    await gsIndexedDb.trimDbItems(20);

    expect(deleted[gsIndexedDb.DB_PREVIEWS]).toEqual([1, 2]);
  });
});
