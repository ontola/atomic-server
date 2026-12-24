import {
  Agent,
  GrantAgentError,
  agentSubjectFromPublicKey,
  grantAgent,
  grantedPlaces,
  publishKeyName,
  revokeAgent,
  type GrantLevel,
  type Store,
} from '@tomic/react';
import { grantFailureMessage } from './connectableDrives';
import { addConnectedApp, forgetConnectedApp } from './connectedApps';
import { driveHasServer } from './driveData';

/** How long the secret waits for the name, which is only cosmetic. */
const NAME_TIMEOUT_MS = 10_000;

export interface CreatedKey {
  subject: string;
  /** Shown once by the caller, and kept nowhere else. */
  secret: string;
  /** False when the name could not be published. The key itself works. */
  named: boolean;
}

/**
 * Whether the server in use can answer a script that asks for `subject`. Not
 * for a drive that only lives on the person's devices (Cloud Vault or not).
 */
export function placeHasServer(store: Store, subject: string): boolean {
  const drive = store.driveOfSubject(subject);

  return (
    !store.isUnhostedSubject(subject) &&
    driveHasServer(store, drive) &&
    !store.isDriveRefusedByServer(drive)
  );
}

/**
 * Make a key of its own (a new Agent) with rights on one place, for a script
 * or service. The person's own secret plays no part: they sign the grant, the
 * new key signs its own name.
 *
 * The secret is only returned once the server knows the grant and the key is
 * in the person's list, where it can be revoked. Anything before that failing
 * takes the grant back and throws. The secret is then lost, so whatever could
 * not be taken back is of no use to anyone.
 */
export async function createKey(
  store: Store,
  {
    name,
    target,
    level,
    home,
  }: { name: string; target: string; level: GrantLevel; home: string },
): Promise<CreatedKey> {
  if (!placeHasServer(store, target)) {
    const message = 'No server hosts this place, so a key cannot reach it.';

    throw new Error(message);
  }

  if (!store.canCommitSubject(target)) {
    throw new Error(needsConnection());
  }

  const keys = await Agent.generateKeyPair();
  const { subject } = agentSubjectFromPublicKey(keys.publicKey);

  try {
    const { undelivered } = await grantAgent(store, subject, [target], level);

    if (undelivered.length > 0) {
      throw new Error(needsConnection());
    }
  } catch (e) {
    await undoGrant(store, subject, target);

    throw e instanceof GrantAgentError
      ? new Error(await describeGrantFailure(store, e, name, target))
      : e;
  }

  try {
    await addConnectedApp(store, home, subject, [target]);
  } catch (e) {
    await undoGrant(store, subject, target);
    await forgetConnectedApp(store, home, subject).catch(() => undefined);

    const reason = e instanceof Error ? e.message : String(e);
    const message = `No key was made, because it could not be added to your list of keys: ${reason}`;

    throw new Error(message, { cause: e });
  }

  const secret = Agent.buildSecret(keys.privateKey, subject);
  const named = await Promise.race([
    publishKeyName(store, secret, name).then(
      () => true,
      () => false,
    ),
    new Promise<boolean>(resolve =>
      setTimeout(() => resolve(false), NAME_TIMEOUT_MS),
    ),
  ]);

  return { subject, secret, named };
}

/** A message in an `Error` call itself is not offered for translation. */
function needsConnection(): string {
  return 'Making a key needs a connection to the server.';
}

async function undoGrant(store: Store, key: string, target: string) {
  await revokeAgent(store, key, {
    known: grantedPlaces(store, [target]),
  }).catch(() => undefined);
}

async function describeGrantFailure(
  store: Store,
  error: GrantAgentError,
  name: string,
  target: string,
): Promise<string> {
  const { title } = await store.getResource(target);
  const server = store.serverForSubject(target);

  return grantFailureMessage(
    error.failed,
    () => title,
    name,
    URL.canParse(server) ? new URL(server).host : server,
  );
}
