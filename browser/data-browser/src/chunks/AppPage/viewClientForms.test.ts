// @vitest-environment jsdom
// @wc-ignore-file
import { beforeAll, beforeEach, expect, it, vi } from 'vitest';

// The sandbox of a frame blocks forms: there, the browser sends no `submit`.
const native = vi.fn();

beforeAll(async () => {
  // @ts-expect-error plain JS, which runs inside the frame
  await import('./viewClient.js');
  // After the client, so what it left to the browser.
  window.addEventListener('click', e => e.defaultPrevented || native());
});

beforeEach(() => {
  native.mockClear();
  document.body.innerHTML = `
    <form id="add"><input id="name" required><button>Voeg toe</button>
    <button type="button">Terug</button></form>
    <form id="find"><input id="text"></form>`;
});

const at = <T extends HTMLElement>(selector: string) =>
  document.querySelector<T>(selector)!;

function submits(selector: string) {
  const heard = vi.fn((event: Event) => event.preventDefault());
  at(selector).addEventListener('submit', heard);

  return heard;
}

it('tells an app that its form was submitted, once its fields are right', () => {
  const heard = submits('#add');
  const button = at('#add button');

  button.click();
  expect(heard).not.toHaveBeenCalled();

  at<HTMLInputElement>('#name').value = 'Oma';
  button.click();
  expect(heard).toHaveBeenCalledOnce();
  expect(heard.mock.calls[0][0]).toMatchObject({ submitter: button });
  expect(native).not.toHaveBeenCalled();

  at('#add button[type="button"]').click();
  // One that the app handles itself.
  button.onclick = event => event.preventDefault();
  button.click();
  expect(heard).toHaveBeenCalledOnce();
});

it('does so for Enter in a form without a button', () => {
  const enter = () =>
    new KeyboardEvent('keydown', {
      key: 'Enter',
      bubbles: true,
      cancelable: true,
    });
  const find = submits('#find');
  const add = submits('#add');
  at('#text').dispatchEvent(enter());
  // There the browser clicks the button.
  at('#name').dispatchEvent(enter());

  expect(find).toHaveBeenCalledOnce();
  expect(add).not.toHaveBeenCalled();
});
