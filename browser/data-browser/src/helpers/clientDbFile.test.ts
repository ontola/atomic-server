import { afterEach, describe, expect, it, vi } from 'vitest';
import { clientDbFileIsNew } from './clientDbFile';

const NAME = 'atomic_data.agent.redb';

/** OPFS holding `files`; reading any other name fails with `error`. */
function stubFiles(files: string[], error = 'NotFoundError') {
  const getFileHandle = vi.fn(async (name: string) => {
    if (!files.includes(name)) throw new DOMException('no', error);

    return {};
  });
  vi.stubGlobal('navigator', {
    storage: { getDirectory: async () => ({ getFileHandle }) },
  });

  return getFileHandle;
}

afterEach(() => vi.unstubAllGlobals());

describe('clientDbFileIsNew', () => {
  it('is true when neither the database nor the legacy one exists', async () => {
    const getFileHandle = stubFiles([]);
    expect(await clientDbFileIsNew(NAME)).toBe(true);
    // Never with `create`, which would make the file it asks about.
    expect(getFileHandle.mock.calls).toEqual([[NAME], ['atomic_data.redb']]);
  });

  it.each([NAME, 'atomic_data.redb'])('is false when %s exists', async file => {
    stubFiles([file]);
    expect(await clientDbFileIsNew(NAME)).toBe(false);
  });

  it('is false for any other error, and without OPFS', async () => {
    stubFiles([], 'NotAllowedError');
    expect(await clientDbFileIsNew(NAME)).toBe(false);
    vi.stubGlobal('navigator', {});
    expect(await clientDbFileIsNew(NAME)).toBe(false);
  });
});
