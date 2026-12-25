/**
 * The signed-in agent between page loads. As in the data browser: a WebCrypto
 * key pair that cannot be read out, so a script that gets onto the page
 * cannot take the identity with it. Where WebCrypto has no Ed25519, nothing
 * is kept and the person signs in again after a reload.
 */
import { Agent, SubtleCryptoProvider } from '@tomic/lib';

const DATABASE = 'atomic-web';
const TABLE = 'agent';
const KEY = 'current';

interface Kept {
  keys: CryptoKeyPair;
  subject: string;
  initialDrive?: string;
  privateDrive?: string;
}

function run<T>(
  mode: IDBTransactionMode,
  action: (table: IDBObjectStore) => IDBRequest<T>,
): Promise<T> {
  return new Promise((resolve, reject) => {
    const opening = indexedDB.open(DATABASE, 1);
    opening.onupgradeneeded = () => opening.result.createObjectStore(TABLE);
    opening.onerror = () => reject(opening.error);

    opening.onsuccess = () => {
      const db = opening.result;
      const change = db.transaction(TABLE, mode);
      const request = action(change.objectStore(TABLE));

      change.oncomplete = () => {
        db.close();
        resolve(request.result);
      };

      change.onabort = () => {
        db.close();
        reject(change.error);
      };
    };
  });
}

export async function keepAgent(agent: Agent, secret: string): Promise<void> {
  try {
    const [keys] = await SubtleCryptoProvider.createKeysFromSecret(secret);
    const kept: Kept = {
      keys,
      subject: agent.subject!,
      initialDrive: agent.initialDrive,
      privateDrive: await agent.privateDriveSubject(),
    };
    await run('readwrite', table => table.put(kept, KEY));
  } catch (e) {
    console.warn('[atomic] the account is not kept in this browser:', e);
    await forgetAgent();
  }
}

export async function keptAgent(): Promise<Agent | undefined> {
  try {
    const kept = await run<Kept | undefined>('readonly', t => t.get(KEY));
    if (!kept) return undefined;
    const agent = Agent.fromCryptoKeyPair(
      kept.keys,
      kept.subject,
      kept.initialDrive,
    );
    agent.privateDrive = kept.privateDrive;

    return agent;
  } catch (e) {
    console.warn('[atomic] could not read the account of this browser:', e);

    return undefined;
  }
}

export async function forgetAgent(): Promise<void> {
  try {
    await run('readwrite', table => table.delete(KEY));
  } catch (e) {
    console.warn('[atomic] could not forget the account of this browser:', e);
  }
}
