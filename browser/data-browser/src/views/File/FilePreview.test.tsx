// @vitest-environment jsdom
// @wc-ignore-file
import { cleanup, fireEvent, render } from '@testing-library/react';
import { ThemeProvider } from 'styled-components';
import { afterEach, expect, it, vi } from 'vitest';
import { buildTheme } from '../../styling';
import { FilePreview } from './FilePreview';

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

it('applies reduced data before fetching and limits Load anyway to the selected source', async () => {
  vi.stubGlobal('matchMedia', (query: string) => ({
    matches: query === '(prefers-reduced-data: reduce)',
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
  }));
  const request = vi.fn(async () => new Response('File contents'));
  vi.stubGlobal('fetch', request);

  const preview = (downloadUrl: string) => (
    <ThemeProvider theme={buildTheme(false, '#1b50d8')}>
      <FilePreview
        subject='did:ad:file'
        file={{
          loading: false,
          mimeType: 'text/plain',
          bytes: 100 * 1024 + 1,
          downloadUrl,
          downloadFile: vi.fn(),
        }}
      />
    </ThemeProvider>
  );

  const view = render(preview('/first'));
  expect(request).not.toHaveBeenCalled();
  fireEvent.click(view.getByRole('button', { name: /Load anyway/ }));
  await view.findByText('File contents');
  expect(request).toHaveBeenCalledTimes(1);

  view.rerender(preview('/replacement'));
  expect(view.queryByText('File contents')).toBeNull();
  expect(view.getByRole('button', { name: /Load anyway/ })).toBeTruthy();
  expect(request).toHaveBeenCalledTimes(1);
});
