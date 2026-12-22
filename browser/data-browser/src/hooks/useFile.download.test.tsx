// @vitest-environment jsdom
// @wc-ignore-file
import { afterEach, describe, expect, it, vi } from 'vitest';
import { renderHook, waitFor } from '@testing-library/react';
import type { ReactNode } from 'react';
import { Resource, Store, StoreContext, server } from '@tomic/react';
import { useFileInfo } from '@tomic/resource-ui/hooks/useFile';

const downloadUrl = 'https://example.com/download/files/page';

function fileResource(mimetype: string, blobHash: string) {
  const resource = new Resource('did:ad:file-download');
  const values = new Map([
    [server.properties.downloadUrl, downloadUrl],
    [server.properties.mimetype, mimetype],
    [server.properties.filesize, 10],
    [server.properties.filename, 'report.html'],
    [
      'https://atomicdata.dev/properties/blob',
      `did:ad:blob:${blobHash.repeat(32)}`,
    ],
  ] as [string, string | number][]);
  vi.spyOn(resource, 'get').mockImplementation(property =>
    values.get(property),
  );

  return resource;
}

describe('downloading a file', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  const setup = async (local: boolean) => {
    const store = new Store({
      serverUrl: 'https://example.com',
      connect: false,
    });

    if (local) {
      const clientDb = { getBlob: async () => new Uint8Array([60, 104, 49]) };
      vi.spyOn(store, 'getClientDb').mockReturnValue(
        clientDb as unknown as NonNullable<ReturnType<Store['getClientDb']>>,
      );
    }

    // Every object URL made, with the Blob behind it.
    const blobs = new Map<string, Blob>();
    vi.spyOn(URL, 'createObjectURL').mockImplementation(blob => {
      const url = `blob:https://example.com/${blobs.size + 1}`;
      blobs.set(url, blob as Blob);

      return url;
    });
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string) => ({ blob: async () => blobs.get(url)! })),
    );
    const open = vi.spyOn(window, 'open').mockReturnValue(null);
    const clicked: HTMLAnchorElement[] = [];
    vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(
      function (this: HTMLAnchorElement) {
        clicked.push(this);
      },
    );

    const resource = fileResource('text/html', local ? 'cd' : 'ef');
    const { result } = renderHook(() => useFileInfo(resource), {
      wrapper: ({ children }: { children: ReactNode }) => (
        <StoreContext value={store}>{children}</StoreContext>
      ),
    });
    await waitFor(() => expect(result.current.loading).toBe(false));

    return { result, open, clicked, blobs };
  };

  it('saves a local file that claims to be a page, and never opens it', async () => {
    const { result, open, clicked, blobs } = await setup(true);

    expect(result.current.downloadUrl).toMatch(/^blob:/);
    result.current.downloadFile();
    await waitFor(() => expect(clicked).toHaveLength(1));

    expect(open).not.toHaveBeenCalled();
    expect(clicked[0].download).toBe('report.html');
    expect(blobs.get(clicked[0].href)?.type).toBe('application/octet-stream');
    // The object URL the views read is not a page either.
    expect(blobs.get(result.current.downloadUrl!)?.type).toBe(
      'application/octet-stream',
    );
  });

  it("opens the server's download, which is sent as an attachment", async () => {
    const { result, open, clicked } = await setup(false);

    result.current.downloadFile();

    expect(open).toHaveBeenCalledWith(downloadUrl);
    expect(clicked).toHaveLength(0);
  });
});
