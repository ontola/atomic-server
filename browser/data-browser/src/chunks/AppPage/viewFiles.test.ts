import { describe, expect, it, vi } from 'vitest';
import { server, BLOB, type Store } from '@tomic/lib';
import { appUploadFile, atomicFileDownload, readViewFile } from './viewFiles';

const origin = 'https://atomic.example';
const hash = 'a'.repeat(64);
const path = `/download/files/${hash}`;

describe('app file access', () => {
  it('only uses the connected Atomic node and its content-addressed path', () => {
    expect(
      atomicFileDownload(origin, `https://elsewhere.test${path}`),
    ).toBeUndefined();
    expect(atomicFileDownload(origin, `${origin}${path}?q=3`)).toBeUndefined();
    expect(atomicFileDownload(origin, `${origin}/app/show`)).toBeUndefined();
    expect(atomicFileDownload(origin, `${origin}${path}`)?.href).toBe(
      origin + path,
    );
    expect(
      atomicFileDownload(origin, 'https://elsewhere.test/url', hash)?.href,
    ).toBe(origin + path);
  });

  it('reads a local File only after authorizing both subjects', async () => {
    const authorizeRead = vi.fn(async () => {});
    const getBlob = vi.fn(async () => new Uint8Array([1, 2, 3]));
    const store = {
      getResource: async () => ({
        subject: 'did:ad:file',
        hasClasses: (classSubject: string) =>
          classSubject === server.classes.file,
        get: (property: string) =>
          ({
            [BLOB]: `did:ad:blob:${hash}`,
            [server.properties.mimetype]: 'image/png',
          })[property],
      }),
      getClientDb: () => ({ getBlob }),
    } as unknown as Store;
    const result = await readViewFile(
      store,
      'file alias',
      () => {},
      authorizeRead,
    );
    expect(authorizeRead.mock.calls).toEqual([['file alias'], ['did:ad:file']]);
    expect(result?.type).toBe('image/png');
    expect(new Uint8Array(await result!.arrayBuffer())).toEqual(
      new Uint8Array([1, 2, 3]),
    );
    expect(getBlob).toHaveBeenCalledOnce();

    authorizeRead.mockRejectedValueOnce(new Error('Denied'));
    await expect(
      readViewFile(store, 'file alias', () => {}, authorizeRead),
    ).rejects.toThrow('Denied');
    expect(getBlob).toHaveBeenCalledOnce();
  });

  it('accepts a browser File for upload', () => {
    const file = new File(['abc'], 'example.txt');
    expect(appUploadFile(file)).toBe(file);
    expect(() => appUploadFile({ name: file.name, size: 3 })).toThrow(
      'Select a file',
    );
  });
});
