// @wc-ignore-file
import { readFileSync } from 'node:fs';
import { expect, it } from 'vitest';

/** Runs in each frame of the desktop app (`desktop/src/lib.rs`). */
const SCRIPT = readFileSync(
  new URL('../../../../desktop/src/frame_handles.js', import.meta.url),
  'utf8',
);

const run = (window: object) =>
  new Function('window', SCRIPT)({ top: {}, ...window });

it('takes both handles, also when the browser holds on to one', () => {
  class WebKit {
    public get messageHandlers() {
      return 'handles';
    }
  }

  Object.defineProperty(WebKit.prototype, 'messageHandlers', {
    value: 'handles',
    configurable: false,
  });
  const chrome = { webview: 'handles' };
  run({ webkit: new WebKit(), chrome });

  expect(chrome.webview).toBeUndefined();
});

it('leaves the page itself alone', () => {
  const chrome = { webview: 'handles' };
  const window = { chrome, top: undefined as unknown };
  window.top = window;
  new Function('window', SCRIPT)(window);

  expect(chrome.webview).toBe('handles');
});
