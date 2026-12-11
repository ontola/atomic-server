import {
  Agent,
  agentPublicKey,
  agentSubject,
  core,
  type Resource,
  type SaveOptions,
  type Store,
} from '@tomic/react';
import { keepSecretForBackup, saveAgentToIDB } from './agentStorage';
import { getManagedPortalUrl } from './managed/cloudSync';
import { isOriginWithoutNode } from './originNode';
import { isRunningInTauri } from './tauri';

/**
 * Write the Agent resource every identity has: its public key and class, and
 * its display name when it has one. The personal drive is linked to this
 * resource afterwards, which is what makes the identity count as having a
 * workspace (`localAgentWorkspace`).
 */
export async function saveAgentResource(
  store: Store,
  agent: string,
  name?: string,
  saveOptions?: SaveOptions,
): Promise<Resource> {
  const resource = store.getResourceLoading(agent, { newResource: true });

  await resource.set(core.properties.publicKey, agentPublicKey(agent) ?? '');
  await resource.set(core.properties.isA, [core.classes.agent]);

  if (name) await resource.set(core.properties.name, name);

  await resource.save(saveOptions);

  return resource;
}

/**
 * Whether an identity started here is unhosted: on a portal or node-less
 * origin no server can host it. On a normal node it is made on that
 * server, and the desktop and Android apps keep it in their embedded node.
 */
export function newIdentityIsUnhosted(
  store: Pick<Store, 'getServerUrl'>,
): boolean {
  return (
    !isRunningInTauri() &&
    !!(getManagedPortalUrl() || isOriginWithoutNode(store.getServerUrl()))
  );
}

/**
 * Start without an account: mint a real agent on this device, keep it local,
 * and give it its personal drive straight away.
 *
 * Nothing here is disposable. The key is stored like any account's (not
 * `adoptOnDevice: false`) and the personal drive exists
 * before this resolves, so the reconcile gate never mistakes the identity for
 * an empty one.
 *
 * Unhosted exactly when `NewIdentitySection` makes it so: on a portal or
 * node-less origin (hosted) nothing can host it, and unhosted is what lets a
 * later sign-in bring this workspace along (`canBringAlong`); on a normal node
 * the identity and drive are made on that server.
 *
 * Returns the agent to hand to `setAgent` and the drive to open.
 */
export async function startLocalIdentity(
  store: Store,
): Promise<{ agent: Agent; drive: string; agentResource: Resource }> {
  const keys = await Agent.generateKeyPair();
  const did = agentSubject(keys.publicKey);
  // Use the session signer from the start. Replacing it after creating the
  // home would discard the home verification and repeat those checkpoints.
  const agent = await Agent.fromSecret(Agent.buildSecret(keys.privateKey, did));
  const unhosted = newIdentityIsUnhosted(store);

  try {
    store.setAgent(agent);
    // Registered before anything async so no consumer fetches an unhosted
    // agent from a server that has never heard of it.
    if (unhosted) store.registerUnhostedDrive(did);
    const agentResource = await saveAgentResource(store, did, undefined, {
      localFirst: true,
    });

    const drive = await store.ensurePrivateDrive(undefined, {
      unhosted,
      localFirst: true,
      freshAgent: agentResource,
    });
    agent.initialDrive = drive.subject;
    const secret = Agent.buildSecret(keys.privateKey, did, drive.subject);

    await saveAgentToIDB(secret);
    // Sealed for the account backup a later sign-up needs: this is the only
    // moment the secret exists in plaintext. Best-effort.
    await keepSecretForBackup(secret).catch(() => undefined);

    return { agent, drive: drive.subject, agentResource };
  } catch (error) {
    // Leave no half-made identity behind for a retry to trip over.
    store.setAgent(undefined);

    throw error;
  }
}
