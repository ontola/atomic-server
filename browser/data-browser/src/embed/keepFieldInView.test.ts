// @vitest-environment jsdom
import { expect, it, vi } from 'vitest';
import { keepFieldInView } from './keepFieldInView';

function resizeTo(height: number) {
  window.innerHeight = height;
  window.dispatchEvent(new Event('resize'));
}

it('scrolls the focused field into view when the keyboard takes room', () => {
  window.innerHeight = 360;
  keepFieldInView();
  const input = document.body.appendChild(document.createElement('input'));
  input.scrollIntoView = vi.fn();

  resizeTo(150);
  expect(input.scrollIntoView).not.toHaveBeenCalled();

  input.focus();
  resizeTo(120);
  expect(input.scrollIntoView).toHaveBeenCalledExactlyOnceWith({
    block: 'nearest',
  });

  resizeTo(360);
  expect(input.scrollIntoView).toHaveBeenCalledTimes(1);
});
