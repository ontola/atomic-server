// @wc-ignore-file
import { describe, expect, it } from 'vitest';
import { getFilePreviewKind } from './fileTypeUtils.js';

describe('file preview availability', () => {
  it.each(['thumbnail', 'card', 'page'] as const)(
    'includes the exact size limit in the %s',
    view => {
      const file = {
        mimeType: 'Application/JSON; charset=utf-8',
        bytes: 100 * 1024,
      };
      expect(getFilePreviewKind(file, view, file.bytes)).toBe('text');
      expect(getFilePreviewKind(file, view, file.bytes - 1)).toBe('too-large');
    },
  );

  it('only offers to load a large file where a viewer is available', () => {
    const pdf = {
      mimeType: 'application/pdf; version=1.7',
      bytes: 20 * 1024 * 1024,
    };
    const limit = 10 * 1024 * 1024;
    expect(getFilePreviewKind(pdf, 'page', limit)).toBe('too-large');
    expect(getFilePreviewKind(pdf, 'page', Infinity)).toBe('pdf');
    expect(getFilePreviewKind(pdf, 'card', limit)).toBeNull();
    expect(getFilePreviewKind(pdf, 'thumbnail', limit)).toBeNull();
    expect(
      getFilePreviewKind(
        { ...pdf, mimeType: 'application/zip' },
        'page',
        limit,
      ),
    ).toBeNull();
  });

  it.each(['audio', 'video'])('keeps %s controls out of thumbnails', kind => {
    const file = { mimeType: `${kind}/mp4`, bytes: 1 };
    expect(getFilePreviewKind(file, 'thumbnail', 10)).toBeNull();
    expect(getFilePreviewKind(file, 'card', 10)).toBe(kind);
  });

  it('uses the same recognized image formats on cards, pages and thumbnails', () => {
    for (const view of ['card', 'page', 'thumbnail'] as const) {
      expect(
        getFilePreviewKind(
          { mimeType: 'Image/BMP; foo=bar', bytes: 1 },
          view,
          1,
        ),
      ).toBe('image');
      expect(
        getFilePreviewKind({ mimeType: 'image/unknown', bytes: 2 }, view, 1),
      ).toBeNull();
    }
  });
});
