import { managedFetch } from './api';
import { Agent, agentSubject } from '@tomic/react';
import { sameAgent, unlockBackup } from './recovery';
import type { RecoverySecret, UnlockMethod } from './recovery';
import { getAgentLink } from './agentLink';
import { shortDid } from './reconcile';
import { isAgentSecret } from '../verifyAgentSecret';
import {
  isValidAppKey,
  sealIdentity,
  type SealedIdentity,
} from './identityHandback';

/**
 * Handing the identity to an app that started a device link with an `app_key`
 * (planning/flutter-secret-handback.md). The page is `/app/send-identity`.
 */

export type LinkDescription = {
  deviceName: string;
  alreadyApproved: boolean;
  /** Null for a link that did not ask for the identity. */
  appKey: string | null;
  /**
   * The site the request was made from, as the provider saw it. Null when the
   * requester did not say (an app outside a browser sends none), and for
   * requests that named one of the provider's own sites, which it leaves out.
   */
  requestedOrigin: string | null;
};

/** `value` as a web origin to show, or null when it is not one. */
export function displayOrigin(value: unknown): string | null {
  if (typeof value !== 'string') return null;

  try {
    const url = new URL(value.trim());

    return (url.protocol === 'http:' || url.protocol === 'https:') &&
      url.origin !== 'null'
      ? url.origin
      : null;
  } catch {
    return null;
  }
}

/** Whether `typed` is the pairing code `code`, however it was spaced or cased. */
export function isSamePairingCode(typed: string, code: string): boolean {
  const plain = (value: string) =>
    value.replace(/[^a-z0-9]/gi, '').toUpperCase();

  return plain(code).length > 0 && plain(typed) === plain(code);
}

export class NoLinkError extends Error {}

/**
 * The account service refused because this app's session came from a device
 * link, and such a session may not hand the identity on. The person has to do
 * it in a browser that is signed in at the account service itself
 * (`portalLinkUrl`).
 */
export class LinkedSessionError extends Error {
  constructor() {
    super(
      'This app was signed in through another device, so it cannot do this. Open the link in a browser where you are signed in to your account.',
    );
  }
}

/** The account service's own page for a device code. */
export function portalLinkUrl(portalUrl: string, code: string): string {
  return `${portalUrl.replace(/\/+$/, '')}/link?code=${encodeURIComponent(code)}`;
}

/** Whether `response` is the service's "not with a linked session" refusal. */
async function isLinkedSessionRefusal(response: Response): Promise<boolean> {
  if (response.status !== 403) return false;

  try {
    const body = (await response.clone().json()) as { error_code?: unknown };

    return body?.error_code === 'linked_session_not_allowed';
  } catch {
    return false;
  }
}

/** What the provider says about a code. Needs the account's cookie session. */
export async function describeLink(code: string): Promise<LinkDescription> {
  const response = await managedFetch(
    `/device-link/code/${encodeURIComponent(code)}`,
  );

  if (response.status === 404) {
    throw new NoLinkError(
      'That code is not valid any more. Ask the device for a new one.',
    );
  }

  if (await isLinkedSessionRefusal(response)) throw new LinkedSessionError();

  if (!response.ok) throw new Error('Could not look up that code.');

  const body = (await response.json()) as {
    device_name?: string;
    already_approved?: boolean;
    app_key?: string | null;
    requested_origin?: string | null;
  };

  return {
    deviceName: body.device_name?.trim() || 'a device',
    alreadyApproved: !!body.already_approved,
    appKey: isValidAppKey(body.app_key) ? body.app_key : null,
    requestedOrigin: displayOrigin(body.requested_origin),
  };
}

/** Store the sealed identity with the link. The provider approves it too. */
export async function depositSealedIdentity(
  code: string,
  sealed: SealedIdentity,
): Promise<void> {
  const response = await managedFetch(
    `/device-link/code/${encodeURIComponent(code)}/identity`,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(sealed),
    },
  );

  if (response.status === 409) {
    throw new Error(
      'This code was already used. Ask the device for a new one.',
    );
  }

  if (await isLinkedSessionRefusal(response)) throw new LinkedSessionError();

  if (!response.ok) throw new Error('Could not send your identity.');
}

/**
 * Unlock for the handoff. A pasted secret proves possession, and the handoff is
 * sealed to the requesting device, so it only has to be the backup's agent, the
 * account's linked agent or the agent signed in here. The backup can be stale.
 * The other methods decrypt the backup, so they must match it.
 */
export async function unlockForSend(
  recovery: RecoverySecret,
  method: UnlockMethod,
  input = '',
  currentAgent?: string,
): Promise<string> {
  if (method !== 'secret') return unlockBackup(recovery, method, input);

  const secret = input.trim();

  if (!isAgentSecret(secret)) throw new Error('That is not a valid secret.');

  const derived = await secretSubject(secret);
  const known = [recovery.agent_subject, currentAgent];

  if (known.some(s => s && sameAgent(s, derived))) return secret;

  const linked = await getAgentLink();

  if (linked && sameAgent(linked.agent_subject, derived)) return secret;

  throw new Error(
    `This secret is for identity ${shortDid(derived)}, but the backup on ${recovery.owner_address ?? recovery.owner_email} holds ${shortDid(recovery.agent_subject)}. Paste the secret you saved for this account, or sign in with another method.`,
  );
}

async function secretSubject(secret: string): Promise<string> {
  return agentSubject(await (await Agent.fromSecret(secret)).getPublicKey());
}

/** Seal the unlocked secret to the app's key and deposit. */
export async function sendIdentity(
  code: string,
  link: LinkDescription,
  recovery: RecoverySecret,
  secret: string,
): Promise<void> {
  if (!link.appKey)
    throw new Error('This device did not ask for your identity.');

  const sealed = await sealIdentity(link.appKey, {
    secret,
    subject: await secretSubject(secret),
    drive: recovery.drive_subject ?? null,
  });

  await depositSealedIdentity(code, sealed);
}
