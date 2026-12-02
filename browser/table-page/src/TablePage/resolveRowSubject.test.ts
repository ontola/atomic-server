import { describe, expect, it, vi } from 'vitest';
import { resolveRowSubject } from './resolveRowSubject.js';
import { subjectListCollection } from './useQuickFilter.js';

describe('resolving a rendered table row', () => {
  it('resolves a session draft without treating it as a collection index', async () => {
    await expect(
      resolveRowSubject({ kind: 'session', key: 'atomic:session-row' }),
    ).resolves.toBe('atomic:session-row');
  });

  it('resolves an existing member from the collection that owns its index', async () => {
    const collection = subjectListCollection(['atomic:Milk']);
    await expect(
      resolveRowSubject({ kind: 'member', collection, index: 0 }),
    ).resolves.toBe('atomic:Milk');
  });

  it('ignores a stale rendered member index without weakening the collection contract', async () => {
    const collection = subjectListCollection([]);
    const read = vi.spyOn(collection, 'getMemberWithIndex');
    await expect(
      resolveRowSubject({ kind: 'member', collection, index: 0 }),
    ).resolves.toBeUndefined();
    expect(read).not.toHaveBeenCalled();
    await expect(collection.getMemberWithIndex(0)).rejects.toThrow(
      'Index out of bounds',
    );
  });

  it.each([-1, 0.5, Number.NaN])(
    'ignores invalid row index %s',
    async index => {
      const collection = subjectListCollection(['atomic:Milk']);
      const read = vi.spyOn(collection, 'getMemberWithIndex');
      await expect(
        resolveRowSubject({ kind: 'member', collection, index }),
      ).resolves.toBeUndefined();
      expect(read).not.toHaveBeenCalled();
    },
  );

  it('ignores a member removed while its page was loading', async () => {
    const collection = subjectListCollection(['atomic:Milk']);
    let count = 1;
    Object.defineProperty(collection, 'totalMembers', { get: () => count });
    let finish!: (subject: string) => void;
    vi.spyOn(collection, 'getMemberWithIndex').mockImplementation(
      () =>
        new Promise(resolve => {
          finish = resolve;
        }),
    );
    const pending = resolveRowSubject({ kind: 'member', collection, index: 0 });
    count = 0;
    finish('atomic:Milk');
    await expect(pending).resolves.toBeUndefined();
  });

  it('preserves unexpected lookup failures for the caller to report', async () => {
    const collection = subjectListCollection(['atomic:Milk']);
    const error = new Error('member page failed to load');
    vi.spyOn(collection, 'getMemberWithIndex').mockRejectedValue(error);
    await expect(
      resolveRowSubject({ kind: 'member', collection, index: 0 }),
    ).rejects.toBe(error);
  });
});
