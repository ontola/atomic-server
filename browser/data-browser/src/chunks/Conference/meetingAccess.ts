// @wc-ignore-file
import { signRequest, type Store } from '@tomic/lib';
import { sha256 } from '@noble/hashes/sha2.js';
import { bytesToHex, utf8ToBytes } from '@noble/hashes/utils.js';
import { getManagedApiBase, managedFetch } from '../../helpers/managed/api';
import { lookUpHost } from '../../helpers/managed/desktopDrive';

const TIMEOUT_MS = 8000;

/** Reading a meeting is enough to join it, recording needs the right to edit. */
export type MeetingRight = 'read' | 'write';

/**
 * How a request to the account service names a meeting: by the statement of
 * the server that hosts its drive about our right, or for a drive that no
 * Cloud Server hosts, by the hash of its subject.
 */
export type MeetingName =
  | { room: string }
  | { access: { statement: string; signature: string } };

/**
 * Why there is no call:
 * - `account`: not signed in to the account service.
 * - `refused`: no right of our own on the meeting.
 * - `later`: something did not work, which may pass.
 */
export type CallRefusal = 'account' | 'refused' | 'later';

/** The call must not go on in another way, such as peer-to-peer. */
export class CallRefused extends Error {
  public constructor(
    public readonly reason: CallRefusal,
    cause?: unknown,
  ) {
    super(`No call: ${reason}`, { cause });
  }
}

/** What a failed answer means, of the account service or the drive's server. */
export const refusalOf = (status: number): CallRefusal =>
  status === 403 ? 'refused' : 'later';

export const roomId = (subject: string) =>
  bytesToHex(sha256(utf8ToBytes(subject)));

/** Throws {@link CallRefused} when the drive's server gives no statement, or
 *  when we cannot find out whether it has one. */
export async function nameMeeting(
  store: Store,
  subject: string,
  right: MeetingRight,
): Promise<MeetingName> {
  try {
    const drive = store.driveOfSubject(subject);
    const api = getManagedApiBase();
    if (!drive || !api) throw new CallRefused('later');

    const host = await lookUpHost(api, drive);
    if (!host) return { room: roomId(subject) };
    if (!host.origin) throw new CallRefused('later');

    return { access: await statement(store, host.origin, subject, right) };
  } catch (e) {
    throw e instanceof CallRefused ? e : new CallRefused('later', e);
  }
}

async function statement(
  store: Store,
  origin: string,
  subject: string,
  right: MeetingRight,
) {
  const agent = store.getAgent();
  if (!agent) throw new CallRefused('refused');

  const asked = await managedFetch('/meetings/nonce', {
    method: 'POST',
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });

  if (!asked.ok) {
    throw new CallRefused(
      asked.status === 401 ? 'account' : refusalOf(asked.status),
    );
  }

  const { nonce } = (await asked.json()) as { nonce: string };
  const url = new URL('/access-statement', origin);
  url.search = new URLSearchParams({ subject, right, nonce }).toString();

  const answer = await fetch(url, {
    headers: await signRequest(url.toString(), agent, {
      Accept: 'application/json',
    }),
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });

  if (!answer.ok) {
    throw new CallRefused(answer.status === 401 ? 'refused' : 'later');
  }

  const signed = (await answer.json()) as Record<string, unknown>;

  if (
    typeof signed.statement !== 'string' ||
    typeof signed.signature !== 'string'
  ) {
    throw new CallRefused('later');
  }

  return { statement: signed.statement, signature: signed.signature };
}
