import { beforeEach, describe, expect, it, vi } from 'vitest';
import { core, Datatype, type Store } from '@tomic/lib';
import {
  commitWebsiteField,
  parseWebsiteFieldValue,
  websiteFieldText,
  WebsiteNumberError,
} from './websiteInlineEditing';

const mocks = vi.hoisted(() => ({
  private: vi.fn(),
  save: vi.fn(),
}));
vi.mock('./websiteModel', async importOriginal => ({
  ...(await importOriginal<typeof import('./websiteModel')>()),
  assertPrivateWebsiteParent: mocks.private,
  saveWebsiteResource: mocks.save,
}));

describe('inline website write boundary', () => {
  const set = vi.fn();
  const canWrite = vi.fn();
  let value: string | number;
  let datatype: string;
  const field = {
    subject: 'row',
    property: 'text',
    original: 'Original',
  };
  const row = {
    set,
    canWrite,
    get: (property: string) =>
      property === core.properties.parent ? 'table' : value,
  };
  const store = {
    getDrive: () => 'drive',
    getAgent: () => ({ subject: 'author' }),
    getResource: async (subject: string) =>
      subject === 'row'
        ? row
        : subject === 'text'
          ? { get: () => datatype }
          : {},
  } as unknown as Store;
  beforeEach(() => {
    vi.clearAllMocks();
    value = 'Original';
    datatype = Datatype.STRING;
    canWrite.mockResolvedValue(true);
    mocks.private.mockResolvedValue(undefined);
    mocks.save.mockResolvedValue(undefined);
  });
  it('writes to the source with the current author', async () => {
    await commitWebsiteField(store, field, 'Updated');
    expect(canWrite).toHaveBeenCalledWith('author');
    expect(mocks.private).toHaveBeenCalledWith(store, 'row');
    expect(set).toHaveBeenCalledWith('text', 'Updated');
    expect(mocks.save).toHaveBeenCalledWith(row);
  });
  it('refuses revoked source rights, public content and non-text fields', async () => {
    canWrite.mockResolvedValue(false);
    await expect(commitWebsiteField(store, field, 'Updated')).rejects.toThrow(
      'cannot edit',
    );
    canWrite.mockResolvedValue(true);
    mocks.private.mockRejectedValueOnce(new Error('Public source'));
    await expect(commitWebsiteField(store, field, 'Updated')).rejects.toThrow(
      'Public source',
    );
    datatype = Datatype.BOOLEAN;
    await expect(commitWebsiteField(store, field, 'Updated')).rejects.toThrow(
      'field type',
    );
    expect(set).not.toHaveBeenCalled();
  });
  it('does not overwrite a concurrent edit or acknowledge an offline save', async () => {
    value = 'Changed elsewhere';
    await expect(commitWebsiteField(store, field, 'Updated')).rejects.toThrow(
      'changed by someone else',
    );
    expect(set).not.toHaveBeenCalled();
    value = 'Original';
    mocks.save.mockRejectedValueOnce(new Error('pending locally'));
    await expect(commitWebsiteField(store, field, 'Updated')).rejects.toThrow(
      'pending locally',
    );
  });
});

describe('inline numbers', () => {
  it('keeps numeric values typed and rejects invalid input', () => {
    expect(parseWebsiteFieldValue(Datatype.FLOAT, '4.25')).toBe(4.25);
    expect(parseWebsiteFieldValue(Datatype.INTEGER, '12')).toBe(12);
    expect(parseWebsiteFieldValue(Datatype.FLOAT, '0')).toBe(0);
    expect(parseWebsiteFieldValue(Datatype.FLOAT, ' ')).toBeUndefined();
    for (const bad of ['NaN', 'Infinity', '4 euros', '0x10'])
      expect(() => parseWebsiteFieldValue(Datatype.FLOAT, bad)).toThrow(
        WebsiteNumberError,
      );
    expect(() => parseWebsiteFieldValue(Datatype.INTEGER, '1.5')).toThrow(
      WebsiteNumberError,
    );
  });

  it('reads a number as people write it in the language of the page', () => {
    expect(websiteFieldText(4.5, 'nl')).toBe('4,5');
    const read = (text: string, lang: string) =>
      parseWebsiteFieldValue(Datatype.FLOAT, text, lang);

    expect(read('4,50', 'nl')).toBe(4.5);
    expect(read('€ 4,50', 'nl')).toBe(4.5);
    expect(read('4.50', 'nl')).toBe(4.5);
    expect(read('1.250', 'nl')).toBe(1250);
    expect(read('1.250,75', 'nl')).toBe(1250.75);
    expect(read('1,250', 'en')).toBe(1250);
    expect(read('-3,5', 'nl')).toBe(-3.5);
    for (const bad of ['1.2.3', '12.34.567', '1,2,3', '-'])
      expect(() => read(bad, 'nl')).toThrow(WebsiteNumberError);
  });
});
