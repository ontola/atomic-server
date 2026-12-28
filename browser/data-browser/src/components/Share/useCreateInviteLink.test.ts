// @vitest-environment jsdom
import { renderHook } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { server, type Resource } from '@tomic/react';
import { Agent, JSCryptoProvider, commits } from '@tomic/lib';
import { savePeerLink } from '../../helpers/browserPeerSync';
import { inviteLinkPrefix, useCreateInviteLink } from './useCreateInviteLink';

let agent: Agent;
const store = {
  isUnhostedDrive: () => false,
  driveOfSubject: () => 'atomic:drive',
  getServerUrl: () => 'http://localhost:9883',
  resources: new Map(),
};

vi.mock('@tomic/react', async importOriginal => ({
  ...(await importOriginal<typeof import('@tomic/react')>()),
  useStore: () => store,
  useCurrentAgent: () => [agent],
}));
vi.mock('../../helpers/managed/session', () => ({
  getManagedAccount: async () => null,
  noteManagedSessionChanged: () => undefined,
}));
vi.mock('../../helpers/browserPeerSync', async importOriginal => ({
  ...(await importOriginal<typeof import('../../helpers/browserPeerSync')>()),
  isOnlyOnNode: () => true,
  savePeerLink: vi.fn(),
  resumePeerLinks: vi.fn(),
}));

describe('a drive that is only in the desktop app', () => {
  afterEach(() => vi.unstubAllEnvs());

  const target = (isDrive: boolean) =>
    ({
      subject: 'atomic:drive',
      hasClasses: (cls: string) => isDrive && cls === server.classes.drive,
    }) as unknown as Resource;

  it('gets an invite that meets this computer, on the web app', async () => {
    const keys = await Agent.generateKeyPair();
    agent = new Agent(
      new JSCryptoProvider(keys.privateKey),
      `atomic:agent:${keys.publicKey}`,
    );
    vi.stubEnv('VITE_MANAGED_PORTAL_URL', 'https://portal.example');
    const { result } = renderHook(() => useCreateInviteLink(target(true)));
    const link = new URL(await result.current({ write: true }));

    expect(link.origin + link.pathname).toBe(
      'https://portal.example/app/invite',
    );
    expect(JSON.parse(atob(link.searchParams.get('token')!))).toMatchObject({
      [server.properties.target]: 'atomic:drive',
      [commits.properties.signer]: agent.subject,
      [server.properties.write]: true,
    });
    expect(savePeerLink).toHaveBeenCalledWith(
      store,
      expect.objectContaining({
        signalingUrl: 'wss://portal.example/webrtc-signal',
      }),
    );
  });

  it('says why there is no link when none can work', async () => {
    vi.stubEnv('VITE_MANAGED_PORTAL_URL', '');
    const drive = renderHook(() => useCreateInviteLink(target(true)));
    await expect(drive.result.current({ write: true })).rejects.toThrow(
      'Put the drive on a server',
    );
    const page = renderHook(() => useCreateInviteLink(target(false)));
    await expect(page.result.current({ write: true })).rejects.toThrow(
      'only share the whole drive',
    );
  });
});

describe('inviteLinkPrefix', () => {
  it('points at the server when the app is served by it', () => {
    expect(inviteLinkPrefix(window.location.origin)).toBe(
      `${window.location.origin}/app/invite?token=`,
    );
  });

  it('points at the app when it is served on its own port, as under Vite', () => {
    expect(inviteLinkPrefix('http://localhost:9885/')).toBe(
      `${window.location.origin}/app/invite?token=`,
    );
  });
});
