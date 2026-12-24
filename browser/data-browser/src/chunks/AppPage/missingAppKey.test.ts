import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  core,
  reissueAppKey,
  revokeAccessAgent,
  server,
  type Store,
} from '@tomic/react';
import { handOverAppKey } from './appKeyHandover';
import { handleRequest } from './hostStore';

vi.mock('@tomic/react', async importOriginal => ({
  ...(await importOriginal<typeof import('@tomic/react')>()),
  signRequest: vi.fn(async () => ({})),
  reissueAppKey: vi.fn(),
  revokeAccessAgent: vi.fn(),
}));
vi.mock('./appKeyHandover', async importOriginal => ({
  ...(await importOriginal<typeof import('./appKeyHandover')>()),
  handOverAppKey: vi.fn(),
}));

const APP = 'did:ad:app';
const DRIVE = 'did:ad:drive';
const REFUSED = 'This app has no key of its own; connect an identity';

type State = { state: 'missing' | 'active' | 'revoked'; agent?: string };

/** What the server holds for the app. */
let held: State;
let writes: number;

beforeEach(() => {
  vi.useFakeTimers({ shouldAdvanceTime: true, advanceTimeDelta: 500 });
  held = { state: 'missing' };
  writes = 0;
  vi.mocked(reissueAppKey).mockResolvedValue({
    agent: 'new',
    secret: 'secret',
    previous: ['old'],
  });
  vi.mocked(handOverAppKey).mockImplementation(async () => {
    held = { state: 'active', agent: 'new' };
  });
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string) => {
      if (url.includes('/app-agent'))
        return Response.json({ handover: 'initialize-only-v1', ...held });
      writes++;

      return held.state === 'active'
        ? Response.json({ subject: 'did:ad:row' })
        : new Response(REFUSED, { status: 400 });
    }),
  );
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

function fakeStore({ mayWrite = true, isA = 'did:ad:app-class' } = {}) {
  const me = { subject: 'did:ad:agent:me' };

  return {
    getAgent: () => me,
    getServerUrl: () => 'https://node.test',
    isUnhostedDrive: () => false,
    isUnhostedSubject: () => false,
    getResource: async (subject: string) => ({
      subject,
      get: (property: string) =>
        property === core.properties.parent && subject !== APP
          ? APP
          : undefined,
      getPropVals: () => ({}),
      hasClasses: (...classes: string[]) => classes.includes(isA),
      canWrite: async () => [mayWrite, undefined],
    }),
  } as unknown as Store;
}

const save = (store: Store) =>
  handleRequest(store, APP, DRIVE, {
    __atomic: true,
    id: 1,
    op: 'save',
    subject: 'did:ad:row',
    propVals: { x: 1 },
  });

describe('an app the server holds no key for', () => {
  it('gets one at its first write, which then lands', async () => {
    const store = fakeStore();
    await expect(save(store)).resolves.toEqual({ subject: 'did:ad:row' });
    expect(writes).toBe(2);
    expect(handOverAppKey).toHaveBeenCalledWith(store, {
      app: APP,
      drive: DRIVE,
      secret: 'secret',
      // Or the open app would reload in the middle of its write.
      quiet: true,
    });
    // The identity whose key is gone loses its rights, and only that one.
    expect(vi.mocked(revokeAccessAgent).mock.calls).toEqual([
      [store, 'old', [APP]],
    ]);
  });

  // These go to the node by another way than an ordinary write.
  it.each([
    ['setMarkdown', { subject: 'did:ad:row', markdown: '# Hi' }],
    ['importFile', { url: 'https://files.example/a.png' }],
  ])('gets one at its first %s too', async (op, extra) => {
    const store = fakeStore();
    await expect(
      handleRequest(store, APP, DRIVE, {
        __atomic: true,
        id: 1,
        op,
        ...extra,
      }),
    ).resolves.toEqual({ subject: 'did:ad:row' });
    expect(writes).toBe(2);
    expect(reissueAppKey).toHaveBeenCalledTimes(1);
  });

  it('gets one key for several writes at once', async () => {
    const store = fakeStore();
    await Promise.all([save(store), save(store), save(store)]);
    expect(reissueAppKey).toHaveBeenCalledTimes(1);
  });

  it('keeps the key of the device that was first', async () => {
    vi.mocked(handOverAppKey).mockImplementation(async () => {
      held = { state: 'active', agent: 'other-device' };
    });
    const store = fakeStore();
    await save(store);
    // Only the key this device made for nothing: the other device has taken
    // back the old one.
    expect(vi.mocked(revokeAccessAgent).mock.calls).toEqual([
      [store, 'new', [APP]],
    ]);
  });

  it('uses the key another device gave it meanwhile', async () => {
    const answer = vi.mocked(fetch).getMockImplementation()!;
    vi.mocked(fetch).mockImplementation(async (url, init) => {
      const response = await answer(url, init);
      held = { state: 'active', agent: 'other-device' };

      return response;
    });
    await save(fakeStore());
    expect(reissueAppKey).not.toHaveBeenCalled();
  });

  it.each([
    ['someone who may only read', fakeStore({ mayWrite: false })],
    ['a packaged app', fakeStore({ isA: server.classes.installation })],
  ])('gets none from or for %s', async (_, store) => {
    await expect(save(store)).rejects.toThrow('no key of its own');
    expect(writes).toBe(1);
    expect(reissueAppKey).not.toHaveBeenCalled();
  });

  it('gets none when somebody revoked it', async () => {
    held = { state: 'revoked' };
    await expect(save(fakeStore())).rejects.toThrow('no key of its own');
    expect(reissueAppKey).not.toHaveBeenCalled();
  });

  it('keeps the old rights and the refusal when the key does not arrive', async () => {
    vi.mocked(handOverAppKey).mockRejectedValue(new Error('offline'));
    await expect(save(fakeStore())).rejects.toThrow('no key of its own');
    expect(writes).toBe(1);
    expect(revokeAccessAgent).not.toHaveBeenCalled();
  });

  it('is no reason to try again for another refusal', async () => {
    vi.mocked(fetch).mockImplementation(
      async () => new Response('Not allowed', { status: 400 }),
    );
    await expect(save(fakeStore())).rejects.toThrow('Not allowed');
    expect(fetch).toHaveBeenCalledTimes(1);
  });
});
