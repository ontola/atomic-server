// @vitest-environment jsdom
import { afterEach, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { WebsitePreview } from './WebsitePreview';
import type { WebsiteArtifact } from './websiteExport';

vi.mock('./useWebsitePreviewHtml', () => ({
  useWebsitePreviewHtml: () => ({ html: '', retry: () => undefined }),
}));

afterEach(cleanup);

it('shows a page without scripts and follows the links between pages', () => {
  const onNavigate = vi.fn();
  render(
    <WebsitePreview
      artifact={{} as WebsiteArtifact}
      pagePath='/'
      onNavigate={onNavigate}
    />,
  );
  const frame = screen.getByTitle<HTMLIFrameElement>('Website preview');
  expect(frame.getAttribute('sandbox')).toBe('allow-same-origin');

  // jsdom does not load `srcdoc`.
  fireEvent.load(frame);
  expect(onNavigate).not.toHaveBeenCalled();

  vi.spyOn(frame.contentDocument!, 'URL', 'get').mockReturnValue(
    'about:blank#/about/',
  );
  fireEvent.load(frame);
  expect(onNavigate).toHaveBeenCalledWith('/about/');
});
