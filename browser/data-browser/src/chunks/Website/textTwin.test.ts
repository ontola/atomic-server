// @vitest-environment jsdom
import { beforeAll, expect, it } from 'vitest';
import { textTwin } from './textTwin';

beforeAll(() => {
  // jsdom lays nothing out.
  const rect = () => new DOMRect();
  Range.prototype.getBoundingClientRect = rect;
  Range.prototype.getClientRects = () => [] as unknown as DOMRectList;
});

function twinOf(html: string, field?: { text: string; isMultiline: boolean }) {
  const frame = document.createElement('iframe');
  const host = document.createElement('div');
  document.body.replaceChildren(frame, host);
  frame.contentDocument!.body.innerHTML = html;
  const element = frame.contentDocument!.body.firstElementChild as HTMLElement;

  return textTwin(
    host,
    field
      ? { kind: 'field', element, subject: 'a', property: 'b' }
      : { kind: 'text', element, node: element.firstChild as Text, number: 0 },
    field,
  );
}

it.each(['normal', 'pre', 'pre-line', 'pre-wrap', 'break-spaces'])(
  'finds no change in a text that nobody typed in (white-space: %s)',
  style => {
    const twin = twinOf(
      `<p style="white-space: ${style}">\n  One,\n  two \n three\n</p>`,
    );

    expect(twin.isMultiline).toBe(style !== 'normal');
    expect(twin.changed()).toBeUndefined();
  },
);

it('finds no change in a value with spaces around it', () => {
  const field = { text: ' One\ntwo ', isMultiline: true };

  expect(twinOf('<p></p>', field).changed()).toBeUndefined();
});

it('keeps the lines that are typed where the page keeps them', () => {
  const pre = twinOf('<p style="white-space: pre-line">One</p>');
  pre.input.textContent = 'One\ntwo';
  expect(pre.changed()).toBe('One\ntwo');

  const plain = twinOf('<p>One</p>');
  plain.input.textContent = 'One\ntwo';
  expect(plain.changed()).toBe('One two');
});
