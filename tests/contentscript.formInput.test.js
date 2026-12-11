import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import { describe, expect, it } from 'vitest';

// contentscript.js is a classic script with no exports, so it is run whole against a
// minimal page and asked for its status the way the extension does.
const source = readFileSync(new URL('../src/js/contentscript.js', import.meta.url), 'utf8');

async function statusAfterKeydown(event) {
  let onKeydown;
  let onMessage;
  runInNewContext(source, {
    console,
    setTimeout,
    document: { body: {}, documentElement: { scrollTop: 0 } },
    window: { addEventListener: (type, listener) => { if (type === 'keydown') onKeydown = listener; } },
    chrome: {
      runtime: {
        connect: () => ({ disconnect() {} }),
        sendMessage() {},
        onMessage: { addListener: (listener) => { onMessage = listener; } },
      },
    },
  });
  await new Promise((resolve) => setTimeout(resolve, 0));
  onMessage({ ignoreForms: true }, null, () => {});
  onKeydown(event);
  let status;
  onMessage({ action: 'requestInfo' }, null, (response) => { status = response.status; });
  return status;
}

const textarea = { tagName: 'TEXTAREA' };
const richEditor = { tagName: 'DIV', isContentEditable: true };
const KEY_1 = 49, KEY_A = 65, KEY_C = 67, KEY_E = 69, KEY_V = 86, KEY_X = 88;

describe('form input detection (#346)', () => {
  it.each([
    ['a letter in a text field', { keyCode: KEY_A, target: textarea }],
    ['a letter in a rich text editor', { keyCode: KEY_A, target: richEditor }],
    ['Ctrl+V', { keyCode: KEY_V, ctrlKey: true, target: textarea }],
    ['Cmd+V', { keyCode: KEY_V, metaKey: true, target: textarea }],
    ['Ctrl+X', { keyCode: KEY_X, ctrlKey: true, target: textarea }],
    ['a character typed with AltGr, reported as Ctrl+Alt', { keyCode: KEY_E, ctrlKey: true, altKey: true, target: textarea }],
  ])('protects the tab after %s', async (_label, event) => {
    expect(await statusAfterKeydown(event)).toBe('formInput');
  });

  it.each([
    ['Ctrl+C in a text field', { keyCode: KEY_C, ctrlKey: true, target: textarea }],
    ['Cmd+C in a rich text editor', { keyCode: KEY_C, metaKey: true, target: richEditor }],
    ['Cmd+1 in a text field', { keyCode: KEY_1, metaKey: true, target: textarea }],
    ['a letter in a read-only field', { keyCode: KEY_A, target: { ...textarea, readOnly: true } }],
    ['a letter outside any field', { keyCode: KEY_A, target: { tagName: 'BODY' } }],
  ])('does not protect the tab after %s', async (_label, event) => {
    expect(await statusAfterKeydown(event)).toBe('normal');
  });
});
