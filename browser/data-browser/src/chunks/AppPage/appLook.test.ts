// @vitest-environment jsdom
// @wc-ignore-file
import { expect, it } from 'vitest';
import { APP_LOOK } from './appLook';

it('has no weight, so that any style of an app wins', () => {
  for (const line of APP_LOOK.split('\n'))
    // An element at most, for what the theme of the host sets by element.
    expect(
      line.slice(0, line.lastIndexOf('{')).replaceAll(/\s+/g, ' '),
    ).toMatch(
      /^(:where\(.*\)( > header > h2)?,? ?(:where\(.*\))?( > header > h2| dt| dd)?) ?$/,
    );
});

it('reaches each kind of field and button, and leaves the main button its own colours', () => {
  document.head.innerHTML = `<style>${APP_LOOK}</style>`;
  document.body.innerHTML =
    '<div class="atomic-ui"><input><input type="submit"><select></select><textarea></textarea><button></button><button class="atomic-button"></button></div>';
  const has = (selector: string, property: 'padding' | 'background') =>
    getComputedStyle(document.querySelector(selector)!)[property] !== '';

  for (const field of [
    'input:not([type])',
    '[type="submit"]',
    'select',
    'textarea',
    'button',
  ]) {
    expect(has(field, 'padding'), field).toBe(true);
    expect(has(field, 'background'), field).toBe(true);
  }

  expect(has('.atomic-button', 'padding')).toBe(true);
  expect(has('.atomic-button', 'background')).toBe(false);
});
