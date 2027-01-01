// @vitest-environment jsdom
// @wc-ignore-file
import { cleanup, render } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { Store, StoreContext } from '@tomic/react';
import { TextPreview } from './TextPreview.js';

// A link needs the host of the app.
vi.mock('../../components/AtomicLink.js', () => ({
  AtomicLink: ({ href }: { href?: string }) => <span>{href}</span>,
}));

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

it('clears the previous file and never previews a failed response as text', async () => {
  const request = vi
    .fn()
    .mockResolvedValueOnce(new Response('First file'))
    .mockResolvedValueOnce(new Response('Server error page', { status: 404 }));
  vi.stubGlobal('fetch', request);

  const view = render(<TextPreview downloadUrl='/one' mimeType='text/plain' />);
  await view.findByText('First file');
  view.rerender(<TextPreview downloadUrl='/two' mimeType='text/plain' />);
  expect(view.queryByText('First file')).toBeNull();
  await view.findByText('Could not display file preview.');
  expect(view.queryByText('Server error page')).toBeNull();
});

it('keeps markdown thumbnails free of nested controls, including Read more', async () => {
  const text = '# Title\n\n[Link](https://example.org)\n\n' + 'x'.repeat(6000);
  vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response(text)));
  const view = render(
    <TextPreview
      nestedInLink
      downloadUrl='/md'
      mimeType='Text/Markdown; charset=utf-8'
    />,
  );
  await view.findByRole('heading', { name: 'Title' });
  expect(view.queryByRole('button')).toBeNull();
  expect(view.queryByRole('link')).toBeNull();
});

it('aborts the previous request and handles a network failure inline', async () => {
  const request = vi
    .fn()
    .mockImplementationOnce(() => new Promise(() => {}))
    .mockRejectedValueOnce(new TypeError('Network unavailable'));
  vi.stubGlobal('fetch', request);
  const view = render(<TextPreview downloadUrl='/one' mimeType='text/plain' />);
  view.rerender(<TextPreview downloadUrl='/two' mimeType='text/plain' />);
  expect(request.mock.calls[0][1].signal.aborted).toBe(true);
  await view.findByText('Could not display file preview.');
});

it('can show the address of an image in Markdown instead of the image', async () => {
  const image = 'https://example.org/a.png';
  vi.stubGlobal(
    'fetch',
    vi
      .fn()
      .mockImplementation(
        async () => new Response(`# Title\n\n![a](${image})`),
      ),
  );
  const store = new Store({ serverUrl: 'http://localhost:9883' });
  const view = render(
    <StoreContext.Provider value={store}>
      <TextPreview
        nestedInLink
        remoteImages='link'
        downloadUrl='/md'
        mimeType='text/markdown'
      />
    </StoreContext.Provider>,
  );
  await view.findByRole('heading', { name: 'Title' });
  view.getByText(image);
  expect(view.container.querySelector('img')).toBeNull();
});
