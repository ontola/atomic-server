// @vitest-environment jsdom
import { expect, it, vi } from 'vitest';
import { parseHtml } from './websiteSource';
import { widerThanScreen } from './websiteWidth';

// jsdom has no layout: `data-right` says where an element ends.
const page = (body: string, width: number) => {
  document.body.innerHTML = parseHtml(body).body.innerHTML;
  const size = (element: Element, name: string, value: number) =>
    Object.defineProperty(element, name, { value, configurable: true });
  size(document.documentElement, 'clientWidth', 390);
  size(document.documentElement, 'scrollWidth', width);
  for (const element of document.body.querySelectorAll('*'))
    vi.spyOn(element, 'getBoundingClientRect').mockReturnValue({
      right: Number(element.getAttribute('data-right') ?? 390),
    } as DOMRect);

  return document;
};

it('names the element that sticks out of the screen', () => {
  const body =
    '<div style="overflow-x: auto"><table data-right="900"></table></div><main><nav id="menu" class="top wide" data-right="512">Home  About</nav></main>';

  expect(widerThanScreen(page(body, 390))).toBeUndefined();
  // What scrolls by itself does not make the page wider.
  expect(widerThanScreen(page(body, 512))).toBe(
    '<nav#menu.top.wide> ("Home About")',
  );
});
