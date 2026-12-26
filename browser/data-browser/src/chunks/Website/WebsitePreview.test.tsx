// @vitest-environment jsdom
import { afterEach, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { WebsitePreview } from './WebsitePreview';
import type { WebsiteArtifact } from './renderWebsite';

vi.mock('./useWebsitePreviewHtml', () => ({
  useWebsitePreviewHtml: (html: string) => ({ html, retry: () => undefined }),
}));

afterEach(cleanup);

const BODY =
  '<table><tr><td>Rosemary</td></tr></table>' +
  '<iframe class="snapshot-view" title="Search Notes" sandbox="allow-scripts" data-snapshot="snapshot-0"></iframe>' +
  '<a href="about/index.html">About</a>';

it('shows a page without scripts, with its table and a note instead of search', () => {
  const onNavigate = vi.fn();
  render(
    <WebsitePreview
      artifact={
        {
          files: { 'index.html': BODY },
          config: { pages: [{ path: '/' }, { path: '/about/' }] },
        } as unknown as WebsiteArtifact
      }
      pagePath='/'
      onNavigate={onNavigate}
    />,
  );
  const frame = screen.getByTitle<HTMLIFrameElement>('Website preview');
  expect(frame.getAttribute('sandbox')).toBe('allow-same-origin');

  // jsdom does not load `srcdoc`.
  const doc = frame.contentDocument!;
  doc.body.innerHTML = BODY;
  fireEvent.load(frame);
  expect(doc.querySelector('iframe')).toBeNull();
  expect(doc.querySelector('table')!.textContent).toBe('Rosemary');
  expect(doc.querySelectorAll('p')).toHaveLength(1);

  fireEvent.click(doc.querySelector('a')!);
  expect(onNavigate).toHaveBeenCalledWith('/about/');
});
