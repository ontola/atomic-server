import { describe, expect, it, vi } from 'vitest';
import { server, type Store } from '@tomic/lib';
import { snapshotDocumentImage, snapshotWebsiteImage } from './websiteMedia';
vi.mock('./optimizeWebsiteImage', () => ({
  optimizeWebsiteImage: async (blob: Blob) => blob,
}));

const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47]);

const storeWith = (mimetype: string, bytes = PNG) =>
  ({
    getResource: async (subject: string) => ({
      subject,
      title: 'Photo',
      hasClasses: (c: string) => c === server.classes.file,
      get: (p: string) =>
        ({
          [server.properties.mimetype]: mimetype,
          'https://atomicdata.dev/properties/blob': `did:ad:blob:${'a'.repeat(64)}`,
        })[p],
    }),
    getClientDb: () => ({ getBlob: async () => bytes }),
  }) as unknown as Store;

describe('website images', () => {
  it('reads a picture from this device', async () => {
    const image = await snapshotWebsiteImage(storeWith('image/png'), 'photo');
    expect([image.type, image.size]).toEqual(['image/png', PNG.length]);
  });
  it('rejects non-image files and oversized media', async () => {
    await expect(
      snapshotWebsiteImage(storeWith('image/svg+xml'), 'photo'),
    ).rejects.toThrow('PNG');
    await expect(
      snapshotWebsiteImage(
        storeWith('image/png', new Uint8Array(50_000_001)),
        'photo',
      ),
    ).rejects.toThrow('50 MB');
  });
  it('reads the pictures of a document, not those of another address', async () => {
    const store = storeWith('');
    const uploaded = `https://drive.example/download/files/${'a'.repeat(64)}`;
    expect((await snapshotDocumentImage(store, uploaded)).type).toBe(
      'image/png',
    );
    expect(
      (
        await snapshotDocumentImage(
          store,
          `data:image/png;base64,${btoa(String.fromCharCode(...PNG))}`,
        )
      ).type,
    ).toBe('image/png');
    await expect(
      snapshotDocumentImage(store, 'https://other.example/a.png'),
    ).rejects.toThrow('another address');
  });
});
