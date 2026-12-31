import { renderHook, waitFor } from '@testing-library/react';
import {
  BLOB,
  CHUNKS,
  hexToBytes,
  type Resource,
  type Store,
} from '@tomic/lib';
import { createElement, type ReactNode } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { StoreContext } from './hooks.js';
import {
  objectUrlType,
  useBlobObjectUrl,
  useFileObjectUrl,
} from './useFileObjectUrl.js';

describe('objectUrlType', () => {
  it('keeps the types a media element or the PDF viewer renders', () => {
    for (const type of [
      'image/png',
      'image/jpeg',
      'image/gif',
      'image/webp',
      'image/avif',
      'image/svg+xml',
      'audio/mpeg',
      'video/mp4',
      'application/pdf',
    ]) {
      expect(objectUrlType(type)).toBe(type);
    }

    expect(objectUrlType(' Image/PNG ')).toBe('image/png');
    expect(objectUrlType('video/mp4; codecs="avc1"')).toBe('video/mp4');
  });

  it('turns every other type into a plain download', () => {
    for (const type of [
      'text/html',
      'text/html; charset=utf-8',
      'application/xhtml+xml',
      'text/xml',
      'application/xml',
      'image/svg+xml-not',
      'text/javascript',
      'text/plain',
      'application/json',
      'multipart/form-data',
      'image/png, text/html',
      '',
      undefined,
    ]) {
      expect(objectUrlType(type)).toBe('application/octet-stream');
    }
  });
});

describe('useBlobObjectUrl', () => {
  afterEach(() => vi.restoreAllMocks());

  const urlFor = async (blobDid: string, mimetype: string) => {
    const blobs: Blob[] = [];
    vi.spyOn(URL, 'createObjectURL').mockImplementation(blob => {
      blobs.push(blob as Blob);

      return `blob:test/${blobs.length}`;
    });
    const clientDb = { getBlob: async () => new Uint8Array([1, 2, 3]) };
    const store = { getClientDb: () => clientDb } as unknown as Store;
    const wrapper = ({ children }: { children: ReactNode }) =>
      createElement(StoreContext.Provider, { value: store }, children);
    const { result } = renderHook(
      () => useBlobObjectUrl(blobDid, undefined, mimetype),
      { wrapper },
    );
    await waitFor(() => expect(result.current).toBe('blob:test/1'));

    return blobs[0];
  };

  it('types the object URL of a file that claims to be a page as a download', async () => {
    const blob = await urlFor(`did:ad:blob:${'ab'.repeat(32)}`, 'text/html');

    expect(blob.type).toBe('application/octet-stream');
  });

  it('keeps the type of an image', async () => {
    const blob = await urlFor(`did:ad:blob:${'cd'.repeat(32)}`, 'image/png');

    expect(blob.type).toBe('image/png');
  });

  it('loads a File that has only a path from the server of the store', async () => {
    const path = `/download/files/${'ef'.repeat(32)}`;

    const urlOn = async (noServer: boolean) => {
      const clientDb = { getBlob: async () => null };
      const store = {
        noServer,
        getClientDb: () => clientDb,
        getServerUrl: () => 'https://example.com',
      } as unknown as Store;
      const wrapper = ({ children }: { children: ReactNode }) =>
        createElement(StoreContext.Provider, { value: store }, children);
      const { result } = renderHook(
        () => useBlobObjectUrl(`atomic:blob:${'ef'.repeat(32)}`, path),
        { wrapper },
      );
      await waitFor(() => expect(result.current).toBeDefined());

      return result.current;
    };

    expect(await urlOn(false)).toBe(`https://example.com${path}`);
    // The embedded page's own server URL is a dummy.
    expect(await urlOn(true)).toBe(path);
  });

  it('opens a file that is stored in chunks', async () => {
    let made: Blob | undefined;
    vi.spyOn(URL, 'createObjectURL').mockImplementation(blob => {
      made = blob as Blob;

      return 'blob:test/chunks';
    });
    const whole = '01'.repeat(32);
    const values: Record<string, unknown> = {
      [BLOB]: `atomic:blob:${whole}`,
      [CHUNKS]: ['02', '03'].map(b => `atomic:blob:${b.repeat(32)}`),
    };
    const clientDb = {
      getBlob: async ([first]: Uint8Array) =>
        first === 1 ? null : new Uint8Array([first]),
      blake3Hash: async () => hexToBytes(whole),
    };
    const store = { getClientDb: () => clientDb } as unknown as Store;
    const wrapper = ({ children }: { children: ReactNode }) =>
      createElement(StoreContext.Provider, { value: store }, children);
    const { result } = renderHook(
      () =>
        useFileObjectUrl({
          get: (property: string) => values[property],
        } as unknown as Resource),
      { wrapper },
    );
    await waitFor(() => expect(result.current).toBe('blob:test/chunks'));

    expect(made?.size).toBe(2);
  });
});
