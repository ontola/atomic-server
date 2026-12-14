// @wc-ignore-file
import { describe, expect, it, vi } from 'vitest';
import type { Store, Resource } from '@tomic/react';
import {
  hasViewApproval,
  rememberViewApproval,
  viewApprovalKey,
} from './viewApproval.js';

describe('collection view approval', () => {
  const renderer = {
    id: 'range',
    version: '1.0.0',
    url: 'https://example.com/range.js',
    sha256: 'f'.repeat(64),
    bindings: { start: 'a', end: 'b' },
  };
  const key = (
    view = renderer,
    agent = 'alice',
    drive = 'one',
    subject = 'table',
  ) =>
    viewApprovalKey(
      {
        getAgent: () => ({ subject: agent }),
        driveOfSubject: () => drive,
      } as unknown as Store,
      { subject, get: () => undefined } as unknown as Resource,
      view,
    );

  it('scopes consent to an identity, drive, table, exact release and mapping', () => {
    const first = key();

    expect(key({ ...renderer, bindings: { end: 'b', start: 'a' } })).toBe(
      first,
    );
    for (const other of [
      key(renderer, 'bob'),
      key(renderer, 'alice', 'two'),
      key(renderer, 'alice', 'one', 'other'),
      key({ ...renderer, version: '2.0.0' }),
      key({ ...renderer, sha256: '0'.repeat(64) }),
      key({ ...renderer, url: 'https://new.example.com/range.js' }),
      key({ ...renderer, bindings: { start: 'b', end: 'a' } }),
    ])
      expect(other).not.toBe(first);
  });

  it('does not give signed-out visitors a shared approval key', () => {
    const store = { getAgent: () => undefined } as unknown as Store;
    expect(
      viewApprovalKey(store, { subject: 'table' } as Resource, renderer),
    ).toBeUndefined();
  });

  it('can remember a choice in a host without persistent storage', () => {
    vi.stubGlobal('localStorage', undefined);

    try {
      const alice = key();
      const bob = key(renderer, 'bob');
      if (!alice || !bob) throw new Error('Missing approval key');
      expect(hasViewApproval(alice)).toBe(false);
      rememberViewApproval(alice);
      expect(hasViewApproval(alice)).toBe(true);
      expect(hasViewApproval(bob)).toBe(false);
    } finally {
      vi.unstubAllGlobals();
    }
  });
});
