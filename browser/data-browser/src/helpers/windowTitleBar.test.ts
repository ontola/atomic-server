// @vitest-environment jsdom
import { expect, it } from 'vitest';
import { historyStep, isReloadKey, isTitleBarPress } from './windowTitleBar';

const HEIGHT = 35;

function press(html: string, init: MouseEventInit = {}): boolean {
  document.body.innerHTML = html;
  let result = false;
  window.addEventListener(
    'mousedown',
    event => {
      result = isTitleBarPress(event, HEIGHT);
    },
    { capture: true, once: true },
  );
  document
    .querySelector('[data-target]')!
    .dispatchEvent(
      new MouseEvent('mousedown', { bubbles: true, clientY: 10, ...init }),
    );

  return result;
}

it('moves the window by the empty top strip only', () => {
  expect(press('<div data-target></div>')).toBe(true);
  expect(press('<div data-target></div>', { clientY: HEIGHT })).toBe(false);
  expect(press('<div data-target></div>', { button: 2 })).toBe(false);
});

it('leaves controls in the strip alone', () => {
  expect(press('<button><svg data-target></svg></button>')).toBe(false);
  expect(press('<p contenteditable="true"><b data-target></b></p>')).toBe(
    false,
  );
  expect(press('<div style="cursor: pointer" data-target></div>')).toBe(false);
});

it('moves the window by the backdrop of a modal, not by its contents', () => {
  expect(press('<dialog open role="dialog" data-target></dialog>')).toBe(true);
  expect(press('<dialog open><button data-target></button></dialog>')).toBe(
    false,
  );
});

it('steps through the history with Ctrl+[ and Ctrl+]', () => {
  const key = (init: KeyboardEventInit) =>
    historyStep(new KeyboardEvent('keydown', init));

  expect(key({ key: '[', ctrlKey: true })).toBe(-1);
  expect(key({ key: ']', ctrlKey: true })).toBe(1);
  expect(key({ key: '[' })).toBeUndefined();
  // AltGr, which types a bracket on many European layouts.
  expect(key({ key: '[', ctrlKey: true, altKey: true })).toBeUndefined();
});

it('reloads with Ctrl+R and F5', () => {
  const key = (init: KeyboardEventInit) =>
    isReloadKey(new KeyboardEvent('keydown', init));

  expect(key({ key: 'r', ctrlKey: true })).toBe(true);
  // Caps Lock on.
  expect(key({ key: 'R', ctrlKey: true })).toBe(true);
  expect(key({ key: 'F5' })).toBe(true);
  expect(key({ key: 'r' })).toBe(false);
  expect(key({ key: 'R', ctrlKey: true, shiftKey: true })).toBe(false);
  expect(key({ key: 'r', ctrlKey: true, altKey: true })).toBe(false);
});
