import {
  canonicalIdentifier,
  conversations,
  core,
  Datatype,
  RequestCancelledError,
  SaveQueuedError,
  server,
  type Agent,
  type Resource,
  type Store,
} from '@tomic/react';
import { membersOf, sameMembers } from './conversationMembers';
import {
  addEpoch,
  encryptionKeyFor,
  hybridKeyFor,
  sealPayload,
  type ConversationMember,
} from './conversationCrypto';

/**
 * Starting, finding and posting in encrypted conversations (DMs and group
 * chats). A conversation is a drive of its own: its members can read it and
 * append to it, and nobody can change it, its creator included, because a
 * `write` on the drive would reach every message in it. Each message is
 * writable by its author only. Messages are SealedMessages, so its host
 * stores ciphertext. See
 * `planning/encrypted-conversations.md`.
 */

const APPEND = 'https://atomicdata.dev/properties/append';

/** Thrown when someone can't be messaged yet. */
export class NoEncryptionKeyError extends Error {
  constructor(public readonly agent: string) {
    super(
      'This person has no encryption key yet. They need to open Atomic once before you can message them.',
    );
    this.name = /* @wc-ignore */ 'NoEncryptionKeyError';
  }
}

/**
 * Thrown when someone's profile could not be read, so whether they have a key
 * is unknown. Not the same as {@link NoEncryptionKeyError}: trying again, or
 * checking the ID, can fix this one.
 */
export class AgentLookupError extends Error {
  constructor(
    public readonly agent: string,
    cause?: unknown,
  ) {
    super(
      "Could not look up this person's encryption key. Check the ID and your connection, then try again.",
      { cause },
    );
    this.name = /* @wc-ignore */ 'AgentLookupError';
  }
}

function requireSubject(agent: Agent | undefined): string {
  if (!agent?.subject) {
    throw new Error('Sign in to use messages.');
  }

  return agent.subject;
}

/**
 * Publishes the agent's `encryptionKey` and `hybridEncryptionKey` (X-Wing) on
 * its Agent resource, so others can start a conversation with it. Confirms the
 * unmerged server values when a receipt cannot prove acceptance of these keys.
 * They are derived from the agent's own key, so every device publishes the
 * same ones. Resolves to the `encryptionKey`.
 */
export async function ensureEncryptionKey(
  store: Store,
  agent: Agent,
): Promise<string> {
  const subject = requireSubject(agent);
  const serverAtStart = store.getServerUrl();

  const assertCurrent = () => {
    const current = store.getAgent()?.subject;

    if (
      !current ||
      canonicalIdentifier(current) !== canonicalIdentifier(subject) ||
      store.getServerUrl() !== serverAtStart
    ) {
      throw new RequestCancelledError(
        'Encryption key publication belongs to a previous identity or server',
      );
    }
  };

  assertCurrent();
  const key = await encryptionKeyFor(agent);
  const hybridKey = await hybridKeyFor(agent);
  assertCurrent();
  const agentResource = await store.getResource(subject);
  assertCurrent();

  if (agentResource.error) throw agentResource.error;

  const published = [
    [conversations.properties.encryptionKey, key],
    [conversations.properties.hybridEncryptionKey, hybridKey],
  ] as const;
  const stale = published.filter(([property, value]) => {
    return agentResource.get(property) !== value;
  });
  const changed = stale.length > 0;

  for (const [property, value] of stale) {
    await agentResource.set(property, value, false);
    assertCurrent();
  }

  // A pending checkpoint already has an owner: let the outbox honor its
  // backoff and finish delivery rather than starting another explicit save.
  // Equality in this optimistic resource does not prove a remote publication.
  if (
    !store.outbox.hasPending(agentResource.subject) &&
    (changed || agentResource.hasUnsavedChanges())
  ) {
    try {
      const receipt = await agentResource.saveWithReceipt();
      assertCurrent();
      if (receipt.boundary === 'server-accepted') return key;
    } catch (error) {
      assertCurrent();
      if (!(error instanceof SaveQueuedError)) throw error;
    }
  }

  // A concurrent save may already have accepted this key while this caller
  // got a no-op/ambiguous receipt, or unrelated profile edits may still be
  // dirty. Confirm the exact public keys from unmerged server values. Ordinary
  // fetchResourceFromServer reads include optimistic local edits and cannot
  // provide this evidence.
  if (store.serverConnected) {
    const snapshot = await store.readServerSnapshot(agentResource.subject);
    assertCurrent();

    if (published.every(([property, value]) => snapshot[property] === value)) {
      return key;
    }
  }

  throw new SaveQueuedError();
}

/** Someone's `encryptionKey` and, if they have one, their
 *  `hybridEncryptionKey`, read fresh from their Agent resource. */
async function memberFor(
  store: Store,
  agent: string,
): Promise<ConversationMember> {
  let key: unknown;
  let hybridKey: unknown;

  try {
    // An ordinary refresh may return the cached profile when disconnected.
    // Only the server can confirm that a recipient currently has no key.
    const snapshot = await store.readServerSnapshot(agent);
    key = snapshot[conversations.properties.encryptionKey];
    hybridKey = snapshot[conversations.properties.hybridEncryptionKey];
  } catch (error) {
    throw new AgentLookupError(agent, error);
  }

  if (typeof key !== 'string' || key === '') {
    throw new NoEncryptionKeyError(agent);
  }

  return typeof hybridKey === 'string' && hybridKey !== ''
    ? { agent, encryptionKey: key, hybridKey }
    : { agent, encryptionKey: key };
}

/** Whether `agent` is one of the members of `conversation`, however spelled. */
export function hasMember(conversation: Resource, agent: string): boolean {
  const read = membersOf(conversation);

  return !!read && read.includes(canonicalIdentifier(agent));
}

/** Whether `conversation` has exactly these members, however they are spelled
 *  (`did:ad:agent:X` and `atomic:agent:X` are the same agent). */
export function hasMembers(conversation: Resource, members: string[]): boolean {
  const read = membersOf(conversation);

  return !!read && sameMembers(read, members);
}

/**
 * Creates a conversation between the signed-in agent and `others`, and
 * returns it saved. The caller lists it on the private drive.
 *
 * An empty `others` is a note to yourself. Nobody else needs a host for it, so
 * it stays on this device like a browser-only drive and never reaches a server
 * (a managed node would refuse it as "not enrolled" anyway). A non-empty
 * `others` that holds nothing but yourself is a mistake and throws.
 */
export async function startConversation(
  store: Store,
  others: string[],
): Promise<Resource> {
  const agent = store.getAgent();
  const me = requireSubject(agent);
  const memberSubjects = [me, ...others.filter(other => other !== me)];
  const noteToSelf = others.length === 0;

  if (memberSubjects.length < 2 && !noteToSelf) {
    throw new Error('Pick someone to message.');
  }

  // Check recipients before confirming our own published key. Both need
  // the server, and an offline lookup should identify the recipient and
  // offer the same recovery as any other failed lookup. Other people need a
  // remotely accepted public key. A private note can derive its key offline
  // and checkpoints it with the local conversation.
  const otherMembers = await Promise.all(
    memberSubjects.slice(1).map(other => memberFor(store, other)),
  );
  const myKey = noteToSelf
    ? await encryptionKeyFor(agent!)
    : await ensureEncryptionKey(store, agent!);
  const members = [
    {
      agent: me,
      encryptionKey: myKey,
      hybridKey: await hybridKeyFor(agent!),
    },
    ...otherMembers,
  ];
  const keyring = await addEpoch(members);

  const conversation = await store.newResource({
    isA: [conversations.classes.conversation, server.classes.drive],
    noParent: true,
    propVals: {
      // Stored data, not UI text: the page shows the members instead.
      [core.properties.name]: /* @wc-ignore */ 'Conversation',
      [core.properties.read]: memberSubjects,
      [APPEND]: memberSubjects,
      [conversations.properties.conversationKeys]: keyring,
    },
    // `append` and the keyring are not in the cached ontology on first use.
    propDatatypes: {
      [APPEND]: Datatype.RESOURCEARRAY,
      [conversations.properties.conversationKeys]: Datatype.STRING,
    },
  });

  // Before the first save: registration is what keeps the genesis out of the
  // outbox. `makeDriveLocal` is for a drive a server may already hold, and
  // verifies its copy against that server first; this one does not exist yet.
  if (noteToSelf) store.registerUnhostedDrive(conversation.subject);

  await conversation.save();
  // The server grants the creator `write` at genesis. Give it up, or the
  // creator could rewrite what the others said.
  conversation.remove(core.properties.write);
  await conversation.save();

  return conversation;
}

/** Encrypts `text` and posts it in `conversation`. */
export async function sendSealedMessage(
  store: Store,
  conversation: Resource,
  text: string,
  replyTo?: string,
): Promise<void> {
  const agent = store.getAgent();
  const me = requireSubject(agent);
  const keyring = conversation.get(conversations.properties.conversationKeys);

  if (typeof keyring !== 'string') {
    throw new Error('This conversation has no keys, so nothing can be sent.');
  }

  const sealed = await sealPayload(agent!, keyring, conversation.subject, {
    text,
    replyTo,
  });

  const message = await store.newResource({
    parent: conversation.subject,
    isA: conversations.classes.sealedMessage,
    propVals: {
      [conversations.properties.sealed]: sealed,
      // Members may only append; the message stays writable by its author.
      [core.properties.write]: [me],
    },
  });

  await message.save();
  store.notifyResourceManuallyCreated(message);
}
