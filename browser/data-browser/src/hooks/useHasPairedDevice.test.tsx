// @vitest-environment jsdom

import { act, renderHook } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { useHasPairedDevice } from './useHasPairedDevice';

const DRIVE = 'did:ad:drive';
let links: { drive: string }[] = [];
let peers: { nodeId: string }[] = [];

vi.mock('@tomic/react', () => ({ useStore: () => ({}) }));
vi.mock('../helpers/browserPeerSync', () => ({
  PEER_LINK_CHANGED: 'atomic-peer-link-changed',
  savedPeerLinks: () => links,
}));
vi.mock('../helpers/knownPeers', () => ({ readKnownPeers: () => peers }));

describe('useHasPairedDevice', () => {
  beforeEach(() => {
    links = [];
    peers = [];
  });

  it('is false with no peer link and no paired node', () => {
    const { result } = renderHook(() => useHasPairedDevice(DRIVE));

    expect(result.current).toBe(false);
  });

  it('is true for a saved peer link of this drive only', () => {
    links = [{ drive: 'did:ad:other' }];
    const { result } = renderHook(() => useHasPairedDevice(DRIVE));

    expect(result.current).toBe(false);

    links = [{ drive: DRIVE }];
    act(() => {
      window.dispatchEvent(new Event('atomic-peer-link-changed'));
    });

    expect(result.current).toBe(true);
  });

  it('is true when a node is paired', () => {
    peers = [{ nodeId: 'did:ad:node:x' }];
    const { result } = renderHook(() => useHasPairedDevice(DRIVE));

    expect(result.current).toBe(true);
  });
});
