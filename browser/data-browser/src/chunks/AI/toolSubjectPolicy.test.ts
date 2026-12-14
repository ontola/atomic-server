// @wc-ignore-file
import { describe, expect, it, vi } from 'vitest';
import { Store, readResourceCompact } from '@tomic/react';
import {
  ToolHostNotAllowedError,
  guardStoreForTools,
  refusedToolOrigin,
} from './toolSubjectPolicy';

const policy = {
  serverUrl: 'https://home.example',
  drives: ['did:ad:drive', 'https://other.example/drives/a', undefined],
};

describe('refusedToolOrigin', () => {
  it('allows identifiers, the own server, drive hosts and the vocabulary', () => {
    for (const subject of [
      'did:ad:abc',
      'atomic:agent:abc',
      'https://home.example/thing',
      'https://drive.home.example/thing',
      'https://other.example/another',
      'https://atomicdata.dev/classes/Class',
      '/relative',
      'shortname',
    ]) {
      expect(refusedToolOrigin(subject, policy), subject).toBeUndefined();
    }
  });

  it('refuses any other host, however it is spelled', () => {
    expect(refusedToolOrigin('https://evil.test/?x', policy)).toBe(
      'https://evil.test',
    );
    expect(refusedToolOrigin('//evil.test/x', policy)).toBe(
      'https://evil.test',
    );
    expect(refusedToolOrigin(' HTTP://evil.test', policy)).toBe(
      'http://evil.test',
    );
    expect(refusedToolOrigin('https://atomicdata.dev.evil.test/', policy)).toBe(
      'https://atomicdata.dev.evil.test',
    );
    expect(refusedToolOrigin('wss://evil.test/ws', policy)).toBe('evil.test');
  });
});

describe('guardStoreForTools', () => {
  const setup = () => {
    // No socket: the guard never reaches one, and a connecting store keeps
    // dialling home.example after the file ends. Its failure logs
    // ("[WS] Connection failed") then race the worker's teardown, which
    // vitest reports as an unhandled EnvironmentTeardownError.
    const store = new Store({ serverUrl: policy.serverUrl, connect: false });
    const fetchSpy = vi.fn(async () => new Response('{}', { status: 404 }));
    store.injectFetch(fetchSpy as unknown as typeof fetch);
    const globalFetch = vi
      .spyOn(globalThis, 'fetch')
      .mockImplementation(fetchSpy as unknown as typeof fetch);

    return {
      fetchSpy,
      globalFetch,
      guarded: guardStoreForTools(store, () => policy),
    };
  };

  it('reads nothing from a host that is not allowed', async () => {
    const { guarded, fetchSpy, globalFetch } = setup();

    // What a tool that reads a resource calls for its subject.
    await expect(
      readResourceCompact(guarded, 'https://evil.test/?x'),
    ).rejects.toThrow(/host https:\/\/evil\.test is not allowed/);
    expect(() => guarded.getResourceLoading('https://evil.test/?x')).toThrow(
      ToolHostNotAllowedError,
    );
    await expect(
      guarded.getResources(['did:ad:abc', 'https://evil.test/b']),
    ).rejects.toThrow(ToolHostNotAllowedError);
    await expect(guarded.getProperty('https://evil.test/prop')).rejects.toThrow(
      ToolHostNotAllowedError,
    );

    expect(fetchSpy).not.toHaveBeenCalled();
    globalFetch.mockRestore();
  });

  it('leaves the rest of the store as it was', () => {
    const { guarded, globalFetch } = setup();

    expect(guarded.getServerUrl()).toBe(policy.serverUrl);
    globalFetch.mockRestore();
  });
});
