// @wc-ignore-file: the errors here never happen in the app's own flows.
import { sha256 } from '@noble/hashes/sha2.js';
import { bytesToHex, utf8ToBytes } from '@noble/hashes/utils.js';
import {
  commits,
  Datatype,
  sameAgent,
  StoreEvents,
  taskSchema,
  type Resource,
  type Store,
} from '@tomic/react';
import { includesAgent } from '@tomic/resource-ui/helpers/agentChoices';
import {
  isInviteExpired,
  taskInvitesOf,
  type TaskInvite,
} from '@tomic/resource-ui/helpers/taskInvites';
import { readInviteGrant } from '../inviteAccess';

const { assignees, invited } = taskSchema.properties;
const EXPIRES_AT = 'https://atomicdata.dev/properties/invite/expiresAt';

/**
 * Recognizes an invite without giving it away: a hash of its signature. Made
 * the same way when inviting and when accepting.
 */
export function inviteId(token: string): string {
  const signature = JSON.parse(atob(token))[commits.properties.signature];

  if (typeof signature !== 'string' || !signature)
    throw new Error('This invite is not signed');

  return bytesToHex(sha256(utf8ToBytes(signature)).slice(0, 16));
}

/** What a task remembers of the invite in `link`. */
export function taskInviteFor(
  link: string,
  details: Pick<TaskInvite, 'by' | 'at' | 'contact' | 'replaces'>,
): TaskInvite {
  const token = new URL(link, window.location.origin).searchParams.get('token');
  if (!token) throw new Error('This link holds no invite');
  const expires: unknown = JSON.parse(atob(token))[EXPIRES_AT];
  const { by, at, contact, replaces } = details;

  return {
    id: inviteId(token),
    by,
    at,
    ...(contact && { contact }),
    ...(typeof expires === 'number' && { expires }),
    ...(replaces && { replaces }),
  };
}

/** The value is one JSON array, so an empty list is no property at all. */
async function setInvites(task: Resource, invites: TaskInvite[]) {
  if (invites.length) {
    await task.set(
      invited,
      invites.map(invite => ({ ...invite })),
      false,
      Datatype.JSON,
    );
  } else {
    task.remove(invited);
  }
}

export async function addTaskInvite(task: Resource, invite: TaskInvite) {
  await setInvites(task, [...taskInvitesOf(task), invite]);

  return task.save();
}

export async function removeTaskInvite(task: Resource, id: string) {
  const invites = taskInvitesOf(task);
  const rest = invites.filter(invite => invite.id !== id);
  if (rest.length === invites.length) return;
  await setInvites(task, rest);
  await task.save();
}

/**
 * Turns the invite with `id` into an assignment to `me`, in one edit: `me`
 * joins the assignees, whoever they replace leaves, and the invite is gone.
 * False when there is nothing to claim. The inviter cannot claim their own.
 */
export async function claimTaskInvite(
  task: Resource,
  id: string,
  me: string,
): Promise<boolean> {
  const invites = taskInvitesOf(task);
  const invite = invites.find(item => item.id === id);
  if (!invite || sameAgent(invite.by, me) || isInviteExpired(invite))
    return false;

  const { replaces } = invite;
  const current = (task.get(assignees) as string[] | undefined) ?? [];
  const next = current.filter(
    agent =>
      !replaces || sameAgent(replaces, me) || !sameAgent(agent, replaces),
  );
  if (!includesAgent(next, me)) next.push(me);

  await task.set(assignees, next, false, Datatype.RESOURCEARRAY);
  await setInvites(
    task,
    invites.filter(item => item !== invite),
  );
  await task.save();

  return true;
}

/** What this page claimed: the watcher below can be first, and the join screen
 * still has to open the task. */
const claimed = new Map<string, string>();

/**
 * After the invite in `token` gave access: assigns its task to the current
 * agent, saved before this resolves. Resolves to the task, or undefined for an
 * invite without one (or your own, or one claimed before).
 *
 * A server invite is for the task itself, read fresh because this device may
 * hold a copy, or a refusal, from before. An invite to a drive no server hosts
 * (`peer`) is for the whole drive, so its task is looked up in the local
 * database.
 */
export async function claimInvitedTask(
  store: Store,
  token: string,
  { peer }: { peer: boolean },
): Promise<string | undefined> {
  const me = store.getAgent()?.subject;
  const grant = readInviteGrant(token);
  if (!me || !grant || (grant.signer && sameAgent(grant.signer, me))) return;
  const id = inviteId(token);

  if (!peer) {
    const task = await store.fetchResourceFromServer(grant.target);
    if (task.error) throw task.error;

    return (await claimTaskInvite(task, id, me)) ? task.subject : undefined;
  }

  const before = claimed.get(id);
  if (before) return before;

  const found = await store.queryLocalDb({
    drive: grant.target,
    property: invited,
  });

  for (const subject of found?.subjects ?? []) {
    const task = await store.getResource(subject);

    if (!task.error && (await claimTaskInvite(task, id, me)))
      return task.subject;
  }

  return claimed.get(id);
}

/**
 * A drive joined over a peer link arrives in parts, so its task can come after
 * the join screen is gone. Claims it then, for the invites this person joined
 * with (`tokens`).
 */
export function watchInvitedTasks(
  store: Store,
  tokens: () => string[],
): () => void {
  const busy = new Set<string>();

  return store.on(StoreEvents.ResourceUpdated, resource => {
    if (resource.loading || resource.error || busy.has(resource.subject))
      return;
    const open = taskInvitesOf(resource).map(invite => invite.id);
    const me = store.getAgent()?.subject;
    if (!open.length || !me) return;
    const id = tokens()
      .map(inviteId)
      .find(own => open.includes(own));
    if (!id) return;

    busy.add(resource.subject);
    void claimTaskInvite(resource, id, me)
      .then(done => done && claimed.set(id, resource.subject))
      .catch(error => store.notifyError(error as Error))
      .finally(() => busy.delete(resource.subject));
  });
}
