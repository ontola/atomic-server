import { describe, expect, it, vi } from 'vitest';
import {
  backupOwnerMismatch,
  tryAutoUnlock,
  unlockMethods,
  type RecoverySecret,
} from './recovery';

const managedFetch = vi.fn();

vi.mock('./api', () => ({
  managedFetch: (...a: unknown[]) => managedFetch(...a),
}));

const KEY = 'B6N8vBQgk8i3VdwbEOhstCY3StFqqFPtC9_AsrhtHHw';

function backup(
  kinds: Array<'webauthn-prf' | 'recovery-code' | 'atomic-assisted'>,
  format_version = 2,
): RecoverySecret {
  return {
    owner_email: 'a@example.com',
    agent_subject: 'did:ad:agent:x',
    encrypted_secret: '',
    encryption_algorithm: 'AES-GCM',
    kdf_algorithm: '',
    kdf_params: {},
    salt: '',
    nonce: '',
    format_version,
    wrappers: kinds.map(wrapper_type => ({
      wrapper_type,
      kdf_algorithm: '',
      kdf_params: {},
      salt: '',
      wrapped_dek: '',
      wrap_nonce: '',
      created_at: 0,
    })),
    created_at: 0,
    updated_at: 0,
  };
}

describe('unlockMethods', () => {
  it('prefers the account when it owns the backup', () => {
    const b = backup(['webauthn-prf', 'atomic-assisted']);

    expect(unlockMethods(b, 'a@example.com')).toEqual(['assisted', 'passkey']);
  });

  it('does not use the assisted wrapper for another account', () => {
    const b = backup(['recovery-code', 'atomic-assisted']);

    expect(unlockMethods(b, 'other@example.com')).toEqual(['code']);
    expect(unlockMethods(b, undefined)).toEqual(['code']);
  });

  it('lists passkey before code, and v1 only knows its password', () => {
    expect(
      unlockMethods(backup(['recovery-code', 'webauthn-prf']), 'x'),
    ).toEqual(['passkey', 'code']);
    expect(unlockMethods(backup([], 1), 'a@example.com')).toEqual(['password']);
  });
});

describe('describeLink and depositSealedIdentity', () => {
  it('reads the app key and device name, ignoring a malformed key', async () => {
    const { describeLink } = await import('./sendIdentity');

    managedFetch.mockResolvedValueOnce(
      new Response(
        JSON.stringify({
          device_name: 'Pixel',
          already_approved: false,
          app_key: KEY,
        }),
      ),
    );
    expect(await describeLink('ABCD-1234')).toEqual({
      deviceName: 'Pixel',
      alreadyApproved: false,
      appKey: KEY,
      requestedOrigin: null,
    });

    managedFetch.mockResolvedValueOnce(
      new Response(JSON.stringify({ device_name: 'Pixel', app_key: 'short' })),
    );
    expect((await describeLink('ABCD-1234')).appKey).toBeNull();
  });

  it('carries the origin the request came from, when it is one', async () => {
    const { describeLink } = await import('./sendIdentity');

    const originOf = async (requested_origin: unknown) => {
      managedFetch.mockResolvedValueOnce(
        new Response(
          JSON.stringify({ device_name: 'Pixel', requested_origin }),
        ),
      );

      return (await describeLink('ABCD-1234')).requestedOrigin;
    };

    expect(await originOf('https://notes.example')).toBe(
      'https://notes.example',
    );
    expect(await originOf('https://notes.example/path?x#y')).toBe(
      'https://notes.example',
    );
    expect(await originOf(null)).toBeNull();
    expect(await originOf('not an origin')).toBeNull();
    expect(await originOf('javascript:alert(1)')).toBeNull();
  });

  it('compares a typed pairing code loosely, and never matches an empty one', async () => {
    const { isSamePairingCode } = await import('./sendIdentity');

    expect(isSamePairingCode(' k3f9 2xqp ', 'K3F9-2XQP')).toBe(true);
    expect(isSamePairingCode('K3F9-2XQQ', 'K3F9-2XQP')).toBe(false);
    expect(isSamePairingCode('', '')).toBe(false);
  });

  it('posts the sealed blob and reports a second deposit', async () => {
    const { depositSealedIdentity } = await import('./sendIdentity');
    const sealed = { epk: 'e', nonce: 'n', ciphertext: 'c' };

    managedFetch.mockResolvedValueOnce(new Response('{}', { status: 200 }));
    await depositSealedIdentity('ABCD-1234', sealed);
    expect(managedFetch).toHaveBeenLastCalledWith(
      '/device-link/code/ABCD-1234/identity',
      expect.objectContaining({ method: 'POST', body: JSON.stringify(sealed) }),
    );

    managedFetch.mockResolvedValueOnce(new Response('{}', { status: 409 }));
    await expect(depositSealedIdentity('ABCD-1234', sealed)).rejects.toThrow(
      /already used/,
    );
  });

  it('tells a linked session to continue in a signed-in browser', async () => {
    const {
      depositSealedIdentity,
      describeLink,
      LinkedSessionError,
      portalLinkUrl,
    } = await import('./sendIdentity');
    const refusal = () =>
      new Response(
        JSON.stringify({
          error: 'refused',
          error_code: 'linked_session_not_allowed',
        }),
        { status: 403 },
      );

    managedFetch.mockResolvedValueOnce(refusal());
    await expect(describeLink('ABCD-1234')).rejects.toBeInstanceOf(
      LinkedSessionError,
    );

    managedFetch.mockResolvedValueOnce(refusal());
    await expect(
      depositSealedIdentity('ABCD-1234', {
        epk: 'e',
        nonce: 'n',
        ciphertext: 'c',
      }),
    ).rejects.toBeInstanceOf(LinkedSessionError);

    // Any other 403 stays the general failure.
    managedFetch.mockResolvedValueOnce(new Response('{}', { status: 403 }));
    await expect(describeLink('ABCD-1234')).rejects.not.toBeInstanceOf(
      LinkedSessionError,
    );

    expect(portalLinkUrl('https://account.example/', 'ABCD 1234')).toBe(
      'https://account.example/link?code=ABCD%201234',
    );
  });
});

describe('unlockBackup with a pasted secret', () => {
  it('rejects a secret that is not the backup agent', async () => {
    const { unlockBackup } = await import('./recovery');

    await expect(
      unlockBackup(backup(['recovery-code']), 'secret', '  not-a-secret '),
    ).rejects.toThrow();
  });
});

describe('backup owner mismatch', () => {
  it('names the address the backup carries', () => {
    const b = backup(['atomic-assisted', 'recovery-code']);

    expect(backupOwnerMismatch(b, 'other@example.com')).toBe(
      'This backup belongs to a@example.com, but you are signed in as other@example.com.',
    );
    expect(backupOwnerMismatch(b, 'a@example.com')).toBeUndefined();
  });

  it('comes back from tryAutoUnlock as the reason', async () => {
    const outcome = await tryAutoUnlock(
      backup(['atomic-assisted', 'recovery-code']),
      'other@example.com',
    );

    expect(outcome).toEqual({
      methods: ['code', 'secret'],
      reason:
        'This backup belongs to a@example.com, but you are signed in as other@example.com.',
    });
  });
});

describe('tryAutoUnlock without the account-alone way', () => {
  it('leaves the assisted wrapper alone and offers what is left', async () => {
    managedFetch.mockClear();

    const outcome = await tryAutoUnlock(
      backup(['atomic-assisted', 'recovery-code']),
      'a@example.com',
      { assisted: false },
    );

    expect(outcome).toMatchObject({ methods: ['code', 'secret'] });
    // The assisted key is asked of the provider; nothing was asked.
    expect(managedFetch).not.toHaveBeenCalled();
  });
});

describe('unlockForSend and sendIdentity', () => {
  async function secretOf() {
    const { Agent, agentSubject } = await import('@tomic/react');
    const { privateKey } = await Agent.generateKeyPair();
    const agent = await Agent.fromSecret(
      Agent.buildSecret(privateKey, 'did:ad:agent:x'),
    );
    const subject = agentSubject(await agent.getPublicKey());

    return { secret: Agent.buildSecret(privateKey, subject), subject };
  }

  it('accepts the linked agent although the backup names another', async () => {
    const { unlockForSend } = await import('./sendIdentity');
    const mine = await secretOf();

    managedFetch.mockResolvedValueOnce(
      new Response(
        JSON.stringify({ agent_subject: mine.subject, linked_at: 1 }),
      ),
    );
    expect(
      await unlockForSend(backup(['recovery-code']), 'secret', mine.secret),
    ).toBe(mine.secret);
  });

  it('rejects an unrelated agent and names both', async () => {
    const { unlockForSend } = await import('./sendIdentity');
    const other = await secretOf();

    managedFetch.mockResolvedValueOnce(new Response('null'));
    await expect(
      unlockForSend(backup(['recovery-code']), 'secret', other.secret),
    ).rejects.toThrow(/a@example\.com.*did:ad:agent:x/);
    await expect(
      unlockForSend(backup(['recovery-code']), 'secret', 'nope'),
    ).rejects.toThrow(/not a valid secret/);
  });

  it('shows the contact address when the backup is keyed by account ID', async () => {
    const { unlockForSend } = await import('./sendIdentity');
    const other = await secretOf();
    const recovery = {
      ...backup(['recovery-code']),
      owner_email: 'acct_123',
      owner_address: 'owner@example.com',
    };

    managedFetch.mockResolvedValueOnce(new Response('null'));
    await expect(
      unlockForSend(recovery, 'secret', other.secret),
    ).rejects.toThrow(/backup on owner@example\.com holds/);
  });

  it('accepts the agent signed in here', async () => {
    const { unlockForSend } = await import('./sendIdentity');
    const mine = await secretOf();

    expect(
      await unlockForSend(
        backup(['recovery-code']),
        'secret',
        mine.secret,
        mine.subject,
      ),
    ).toBe(mine.secret);
  });

  it('deposits the subject of the secret actually sent', async () => {
    const { sendIdentity } = await import('./sendIdentity');
    const mine = await secretOf();
    const sealIdentity = vi.spyOn(
      await import('./identityHandback'),
      'sealIdentity',
    );

    managedFetch.mockResolvedValueOnce(new Response('{}'));
    await sendIdentity(
      'ABCD-1234',
      {
        deviceName: 'P',
        alreadyApproved: false,
        appKey: KEY,
        requestedOrigin: null,
      },
      backup(['recovery-code']),
      mine.secret,
    );
    expect(sealIdentity.mock.calls[0][1]).toMatchObject({
      secret: mine.secret,
      subject: mine.subject,
    });
  });
});
