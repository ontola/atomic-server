import { describe, expect, it } from 'vitest';
import { parseAppDownload } from './appDownload';

describe('app downloads', () => {
  it('only accepts a Blob and a plain filename', () => {
    const blob = new Blob(['exported data']);
    expect(parseAppDownload({ blob, name: 'notes.zip' })).toEqual({
      blob,
      name: 'notes.zip',
    });
    expect(() =>
      parseAppDownload({ blob: 'https://example.com', name: 'notes.zip' }),
    ).toThrow('file');
    expect(() =>
      parseAppDownload({ blob, name: 'elsewhere/notes.zip' }),
    ).toThrow('path');
  });
});
