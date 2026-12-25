// @wc-ignore-file
import { isUnauthorized, server, signRequest, type Store } from '@tomic/lib';
import { sha256 } from '@noble/hashes/sha2.js';
import { bytesToHex, utf8ToBytes } from '@noble/hashes/utils.js';
import { getManagedApiBase, managedFetch } from '../../helpers/managed/api';
import { lookUpHost } from '../../helpers/managed/desktopDrive';

const TIMEOUT_MS = 8000;
const DRIVE_PROPERTY = 'https://atomicdata.dev/properties/drive';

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

/** What a failed answer of the account service means. A 403 has more reasons
 *  than a missing right, so only its code says so. */
async function refusalOf(res: Response): Promise<[CallRefusal, unknown]> {
  if (res.status === 401) return ['account', undefined];
  const code = await res.json().then(
    body => body?.error_code,
    () => undefined,
  );

  return [code === 'meeting_right_required' ? 'refused' : 'later', code];
}

/**
 * Sends a request that names a meeting. A statement is short-lived: when the
 * account service no longer takes it, this asks once for a new one. Throws
 * {@link CallRefused} when a request with a statement fails; the answer to one
 * with a room is up to the caller.
 */
export async function sendNamed(
  name: () => Promise<MeetingName>,
  send: (meeting: MeetingName) => Promise<Response>,
): Promise<Response> {
  for (let retried = false; ; retried = true) {
    const meeting = await name();
    const res = await send(meeting);
    if (res.ok || !('access' in meeting)) return res;

    const [reason, code] = await refusalOf(res);

    if (retried || code !== 'meeting_access_invalid') {
      throw new CallRefused(reason, `HTTP ${res.status} ${code ?? ''}`);
    }
  }
}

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
    const drive = await driveOfMeeting(store, subject);
    const host = await lookUpHost(getManagedApiBase(), drive, TIMEOUT_MS);
    if (!host) return { room: roomId(subject) };
    if (!host.origin) throw new CallRefused('later');

    return { access: await statement(store, host.origin, subject, right) };
  } catch (e) {
    throw e instanceof CallRefused ? e : new CallRefused('later', e);
  }
}

/**
 * The drive of a meeting, only when that is certain. `store.driveOfSubject`
 * answers with the last ancestor it has in memory, or the meeting itself: asked
 * about that one, the directory says that nobody hosts it.
 */
async function driveOfMeeting(store: Store, subject: string): Promise<string> {
  const meeting = await store.getResource(subject);

  if (meeting.error) {
    throw new CallRefused(
      isUnauthorized(meeting.error) ? 'refused' : 'later',
      meeting.error,
    );
  }

  // Named by the meeting itself. The drive need not be readable for us.
  if (meeting.get(DRIVE_PROPERTY)) return store.driveOfSubject(subject);

  for (let top: string | undefined; ; ) {
    const next = store.driveOfSubject(subject);
    const loaded = await store.getResource(next);
    if (loaded.error) throw new CallRefused('later', loaded.error);
    if (loaded.hasClasses(server.classes.drive)) return next;
    // Loading it brought no parent to go on with: this is not in a drive.
    if (next === top) throw new CallRefused('later');
    top = next;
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
    throw new CallRefused((await refusalOf(asked))[0]);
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
