import { Agent } from './agent.js';
import { core } from './ontologies/core.js';
import { dataBrowser } from './ontologies/dataBrowser.js';
import { SaveQueuedError, type Resource, type SaveResult } from './resource.js';
import type { Store } from './store.js';
import { instances } from './urls.js';
import {
  agentPublicKey,
  agentSubject as agentSubjectOf,
  isAgentSubject,
} from './subject.js';

/**
 * Grant-target cache on an issued agent. The live ACL on each target is still
 * what authorization consults; this list is so revoke and the Settings row
 * can find a folder- or page-level grant, not only a workspace.
 *
 * Reuses the data-browser `resources` property (a resourceArray). Target DIDs
 * are unguessable; titles stay behind those resources' own read rights.
 */
const GRANT_TARGETS = dataBrowser.properties.resources;

/** Why issuing failed when the new key's own commits could not be delivered. */
const NEEDS_CONNECTION = 'Creating an app needs a connection to the server';

export interface IssueAccessAgentOpts {
  /** Shown in the App keys list and on the public Agent resource. */
  name: string;
  description?: string;
  /** When true, the new agent is added to `write` as well as `read`. */
  write: boolean;
  /**
   * Resources that receive this key on `read` (and `write` if asked).
   * Any ACL-bearing resource — a workspace, a folder, a page. Rights
   * inherit to children.
   */
  targets: string[];
  /** App keys folder — or any private parent that should own the registry row. */
  parent?: string;
  /**
   * Runs when the new key's own resource is published, before it gets any
   * rights. What it changes on a target without saving goes out in the same
   * commit as the grant. It gets the key, so that a caller who must not lose it
   * can store it first. When it throws, the key gets no rights.
   */
  beforeGrant?: BeforeGrant;
}

export type BeforeGrant = (issued: IssuedAccessAgent) => Promise<void>;

export interface IssuedAccessAgent {
  subject: string;
  secret: string;
}

/**
 * Mint a new Agent, publish its public resource, and grant it rights on the
 * given targets — without switching the store's current agent.
 *
 * The new secret is returned once and is not stored. The caller shows it;
 * lost secrets are rotated by minting again and revoking this one.
 *
 * All or nothing for the new Agent resource: unless it lives on an unhosted
 * drive, its commits must reach the server (or the commit transport) now.
 * Offline, or when a save of it is only queued, this throws and leaves
 * nothing queued for the new key.
 */
export async function issueAccessAgent(
  store: Store,
  opts: IssueAccessAgentOpts,
): Promise<IssuedAccessAgent> {
  const current = store.getAgent();

  if (!current?.subject) {
    throw new Error('Cannot issue an app key while signed out');
  }

  const name = opts.name.trim();

  if (!name) {
    throw new Error('App keys need a name');
  }

  if (opts.targets.length === 0) {
    throw new Error('Choose at least one resource');
  }

  // The new key's Agent resource is signed by that key, which is held only
  // while this call runs. A commit for it that is merely queued would drain
  // later, after the key is gone, signed by the person: the server refuses
  // that forever. So where the commits go to a server (or a host's commit
  // transport), they must be delivered now. An unhosted drive signs at save
  // time and reaches no server, so it works offline.
  const viaServer = !(opts.parent && store.isUnhostedSubject(opts.parent));

  if (viaServer && !store.canCommit) {
    throw new Error(NEEDS_CONNECTION);
  }

  const keys = await Agent.generateKeyPair();
  const subject = agentSubjectOf(keys.publicKey);
  const secret = Agent.buildSecret(keys.privateKey, subject);

  // The server accepts an Agent resource only from the key it names, so the
  // new key signs its own profile (and the targets recorded on it). The
  // grants on the targets are still the signed-in person's commits.
  const issued = Agent.fromSecret(secret, 'js');
  const release = store.signOwnResourceAs(issued);

  try {
    await publishIssuedAgentProfile(store, {
      subject,
      publicKey: keys.publicKey,
      name,
      parent: opts.parent,
      description: opts.description,
      targets: opts.targets,
    });

    try {
      await opts.beforeGrant?.({ subject, secret });
    } catch (e) {
      // Nothing names this key yet, so its published profile can go again.
      await store
        .getResource(subject)
        .then(profile => profile.destroy(issued))
        .catch(() => undefined);
      throw e;
    }

    await grantAccessAgent(store, subject, opts.targets, opts.write);
  } catch (e) {
    // All or nothing for the new key's own resource: leave no queued commit
    // for it behind, nor the local copy that would queue one again.
    store.outbox.discard(subject);
    store.removeResource(subject);
    throw e;
  } finally {
    release();
  }

  return { subject, secret };
}

export function agentSubjectFromPublicKey(value: string): {
  subject: string;
  publicKey: string;
} {
  const trimmed = value.trim();

  if (isAgentSubject(trimmed)) {
    return {
      subject: trimmed,
      publicKey: agentPublicKey(trimmed) ?? trimmed,
    };
  }

  return {
    subject: agentSubjectOf(trimmed),
    publicKey: trimmed,
  };
}

/** @internal Publish the Agent resource of a key the store currently signs for
 * (`Store.signOwnResourceAs`). Fails unless it was delivered now. */
export async function publishIssuedAgentProfile(
  store: Store,
  opts: {
    subject: string;
    publicKey: string;
    name: string;
    parent?: string;
    description?: string;
    targets?: string[];
  },
): Promise<void> {
  const resource = await store.newResource({
    subject: opts.subject,
    parent: opts.parent,
    noParent: !opts.parent,
    isA: core.classes.agent,
    propVals: {
      [core.properties.publicKey]: opts.publicKey,
      [core.properties.name]: opts.name,
      [core.properties.read]: [instances.publicAgent],
      ...(opts.targets ? { [GRANT_TARGETS]: opts.targets } : {}),
      ...(opts.description
        ? { [core.properties.description]: opts.description }
        : {}),
    },
  });
  await saveOwnResource(resource);
  // Agents skip `signChanges` on create (identity is the public key, not a
  // genesis signature). `save()` must have cleared `new`; do it here too so
  // `useChildren` / `applyResourceChange` will admit this row. A `new`
  // resource is treated as a table-row placeholder and never listed.
  resource.new = false;
  await store.notifyResourceManuallyCreated(resource);
}

/**
 * Save the new key's own Agent resource, which must be signed now, while
 * `issueAccessAgent` holds the key: anything short of an acknowledged (or
 * locally signed, for an unhosted drive) save fails the issuing.
 */
async function saveOwnResource(resource: Resource): Promise<void> {
  let status: SaveResult;

  try {
    status = await resource.save();
  } catch (e) {
    if (e instanceof SaveQueuedError) {
      throw new Error(NEEDS_CONNECTION, { cause: e });
    }

    throw e;
  }

  if (status !== 'persisted' && status !== 'noop') {
    throw new Error(NEEDS_CONNECTION);
  }
}

/**
 * Put a new key on the targets' ACLs, as the person. Each target can be a
 * workspace, folder, or any other ACL-bearing resource; children inherit the
 * grant.
 */
async function grantAccessAgent(
  store: Store,
  agentSubject: string,
  targets: string[],
  write: boolean,
): Promise<void> {
  for (const target of targets) {
    const resource = await store.getResource(target);
    resource.push(core.properties.read, [agentSubject], true);

    if (write) {
      resource.push(core.properties.write, [agentSubject], true);
    }

    await resource.save();
  }
}

/** Subjects this key was granted on, as last recorded on the agent. */
export async function grantedTargetsOf(
  store: Store,
  agentSubject: string,
): Promise<string[]> {
  const agent = await store.getResource(agentSubject);

  return recordedTargetsOn(agent);
}

/** What a revocation actually managed to do. */
export interface RevokeReport {
  /** Targets this key was removed from, confirmed by re-reading the ACL. */
  revoked: string[];
  /** Targets checked that did not grant this key in the first place. */
  untouched: string[];
  /** Targets still granting this key, and why. ACCESS PERSISTS on these. */
  failed: { target: string; reason: string }[];
}

/**
 * Remove an issued agent from the given targets' ACLs. The Agent resource is
 * kept as it is: old commits still need the public key, and only the key
 * itself may edit it, so its name and recorded targets stay.
 *
 * Returns what it managed to do rather than succeeding silently. A revoke that
 * quietly leaves access behind is worse than one that fails loudly: the user
 * reads "Key revoked", stops worrying, and the secret still opens their
 * workspaces. So every target is verified by re-reading its ACL after the
 * save, and an unreachable target is reported instead of aborting the rest.
 *
 * `targets` is merged with the list recorded on the key, so a folder-level
 * grant is not missed just because the caller only passed workspaces. A
 * grant on a resource in neither list still survives — say what you checked.
 */
export async function revokeAccessAgent(
  store: Store,
  agentSubject: string,
  targets: string[],
): Promise<RevokeReport> {
  const report: RevokeReport = { revoked: [], untouched: [], failed: [] };
  const recorded = await grantedTargetsOf(store, agentSubject);
  const allTargets = [...new Set([...targets, ...recorded])];

  for (const target of allTargets) {
    try {
      const resource = await store.getResource(target);

      if (resource.error) {
        throw resource.error;
      }

      if (!grantsAgent(resource, agentSubject)) {
        report.untouched.push(target);
        continue;
      }

      await removeFromRights(resource, core.properties.read, agentSubject);
      await removeFromRights(resource, core.properties.write, agentSubject);
      await resource.save();

      // Confirm rather than assume: a save can be rejected by rights or fail
      // to reach the server, and the in-memory resource would still look
      // edited.
      const after = await store.getResource(target);

      if (after.error || grantsAgent(after, agentSubject)) {
        throw new Error('the resource still grants this key after saving');
      }

      report.revoked.push(target);
    } catch (e) {
      report.failed.push({
        target,
        reason: e instanceof Error ? e.message : String(e),
      });
    }
  }

  return report;
}

/** Whether `resource` currently lists `agentSubject` in read or write. */
function grantsAgent(
  resource: Awaited<ReturnType<Store['getResource']>>,
  agentSubject: string,
): boolean {
  return [core.properties.read, core.properties.write].some(property =>
    ((resource.get(property) as string[] | undefined) ?? []).includes(
      agentSubject,
    ),
  );
}

function recordedTargetsOn(
  agent: Awaited<ReturnType<Store['getResource']>>,
): string[] {
  return ((agent.get(GRANT_TARGETS) as string[] | undefined) ?? []).filter(
    Boolean,
  );
}

async function removeFromRights(
  resource: Awaited<ReturnType<Store['getResource']>>,
  property: string,
  agentSubject: string,
): Promise<void> {
  const current = (resource.get(property) as string[] | undefined) ?? [];

  if (!current.includes(agentSubject)) {
    return;
  }

  await resource.set(
    property,
    current.filter(subject => subject !== agentSubject),
  );
}
