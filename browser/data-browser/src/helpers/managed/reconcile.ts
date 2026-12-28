import {
  core,
  isAtomicIdentifier,
  isNotFound,
  isUnauthorized,
  type Store,
} from '@tomic/react';
import { canonicalizeScheme } from '@tomic/lib';
import {
  serverServesGenesis,
  verifiedDriveOrigin,
  type DriveConnectionStore,
} from '../discoverHomeServer';
import { serverURLStorage } from '../serverURLStorage';
import { withDeadline } from '../withDeadline';
import { isOriginWithoutNode } from '../originNode';
import { serverLabel } from '../serverUrl';
import { askDriveServer } from '../../components/DriveServerQuestion/driveServerQuestionState';
import { isRunningInTauri } from '../tauri';
import { connectDesktopHome, rootErrorAt, sharedHost } from './desktopDrive';
import { getManagedApiBase, hasManagedApi } from './api';
import {
  clearManagedAccountBinding,
  readManagedAccountBinding,
} from './binding';
import {
  getManagedEnrollments,
  type ManagedEnrollmentSummary,
} from './enrollmentApi';
import { readAgentLink } from './agentLink';
import { getRecoverySecret, sameAgent } from './recovery';
import { getManagedAccount, type ManagedAccount } from './session';

export type IdentityMismatchReason =
  | 'recovery_agent'
  /** The account is linked to another agent, and holds no backup of it. */
  | 'linked_agent'
  /** The account service could not say which identity the account has. */
  | 'unknown'
  | 'enrollment_agent'
  | 'binding_agent'
  | 'stale_local_agent';

export type IdentityReconcileIssue = {
  managedAccountEmail: string;
  localAgentSubject: string | null;
  expectedAgentSubject: string | null;
  reason: IdentityMismatchReason;
};

export type IdentityReconcileResult =
  | {
      ok: true;
      managedAccount: ManagedAccount | null;
      /** Set when the account itself names this identity, and how. */
      identity?: 'backup' | 'linked';
    }
  | { ok: false; issue: IdentityReconcileIssue };

function activeEnrollmentAgents(
  enrollments: ManagedEnrollmentSummary[],
): string[] {
  const agents: string[] = [];

  for (const enrollment of enrollments) {
    if (enrollment.status === 'Disabled') continue;

    const subject = enrollment.agent_subject;

    if (subject && !agents.some(agent => sameAgent(agent, subject))) {
      agents.push(subject);
    }
  }

  return agents;
}

/**
 * Whether the account already has an identity: one it holds a backup of, or
 * one it is only linked to. `unknown` when the service could not say, which
 * must never be read as `none`: that puts a new identity next to the
 * account's own.
 */
export async function accountIdentity(): Promise<
  | { status: 'none' | 'unknown' }
  | { status: 'backup' | 'linked'; agent: string }
> {
  try {
    const recovery = await getRecoverySecret();

    if (recovery) {
      return recovery.agent_subject
        ? { status: 'backup', agent: recovery.agent_subject }
        : { status: 'unknown' };
    }

    const link = await readAgentLink();

    return link
      ? { status: 'linked', agent: link.agent_subject }
      : { status: 'none' };
  } catch {
    return { status: 'unknown' };
  }
}

/**
 * Returns whether the local Atomic agent aligns with the signed-in Managed Sync
 * account. When there is no Managed session, always ok (self-hosted / unhosted).
 */
export async function evaluateIdentityReconciliation(
  localAgentSubject: string | undefined,
): Promise<IdentityReconcileResult> {
  const managedAccount = await getManagedAccount().catch(() => null);

  if (!managedAccount) {
    return { ok: true, managedAccount: null };
  }

  const [identity, enrollments] = await Promise.all([
    accountIdentity(),
    getManagedEnrollments(true).catch(() => undefined),
  ]);

  const binding = readManagedAccountBinding();
  const bindingAgent =
    binding?.owner_email === managedAccount.email
      ? binding.expected_agent_subject
      : null;

  if (binding && binding.owner_email !== managedAccount.email) {
    clearManagedAccountBinding();
  }

  const enrollmentAgents = activeEnrollmentAgents(enrollments ?? []);

  if (!localAgentSubject) {
    return { ok: true, managedAccount };
  }

  const mismatch = (
    reason: IdentityMismatchReason,
    expectedAgentSubject: string | null,
  ): IdentityReconcileResult => ({
    ok: false,
    issue: {
      managedAccountEmail: managedAccount.email,
      localAgentSubject,
      expectedAgentSubject,
      reason,
    },
  });

  // The account's own word goes first. An older identity can still be on an
  // enrollment or in this browser's binding, and that changes nothing.
  if ('agent' in identity) {
    if (sameAgent(identity.agent, localAgentSubject)) {
      return { ok: true, managedAccount, identity: identity.status };
    }

    return mismatch(
      identity.status === 'backup' ? 'recovery_agent' : 'linked_agent',
      identity.agent,
    );
  }

  // A binding only says what this browser saw last. It is enough to carry on
  // with, never to replace what the account says.
  if (bindingAgent && sameAgent(bindingAgent, localAgentSubject)) {
    return { ok: true, managedAccount };
  }

  if (enrollmentAgents.some(agent => sameAgent(agent, localAgentSubject))) {
    return { ok: true, managedAccount };
  }

  if (identity.status === 'unknown' || !enrollments) {
    return mismatch('unknown', null);
  }

  if (enrollmentAgents.length > 0) {
    return mismatch('enrollment_agent', enrollmentAgents[0]);
  }

  if (bindingAgent) return mismatch('binding_agent', bindingAgent);

  return mismatch('stale_local_agent', null);
}

/**
 * Whether the account may keep backups of `agentSubject`: it names this
 * identity, or none at all. A refused or failed link leaves an account without
 * one, and that is no reason to stop backing up.
 */
export async function accountMayBackUp(agentSubject: string): Promise<boolean> {
  const result = await evaluateIdentityReconciliation(agentSubject);

  return result.ok || result.issue.reason === 'stale_local_agent';
}

/**
 * Whether the signed-in account has an identity of its own, or may have one.
 * Accounts from before links and backups only show it in an enrollment.
 */
export async function accountHasIdentity(): Promise<boolean> {
  if ((await accountIdentity()).status !== 'none') return true;

  return getManagedEnrollments(true).then(
    enrollments => activeEnrollmentAgents(enrollments).length > 0,
    () => true,
  );
}

/**
 * Whether the account has another identity than the one here, without a
 * backup to unlock it with. Then only the person can say which one to use. An
 * older enrollment alone is that question for a guest; anyone else signed in
 * here with an identity of their own.
 */
export function needsIdentityChoice(
  result: IdentityReconcileResult,
  isGuest: (agent: string) => boolean,
): result is Extract<IdentityReconcileResult, { ok: false }> & {
  issue: { localAgentSubject: string; expectedAgentSubject: string };
} {
  if (result.ok) return false;

  const { reason, localAgentSubject, expectedAgentSubject } = result.issue;

  return (
    !!localAgentSubject &&
    !!expectedAgentSubject &&
    (reason === 'linked_agent' ||
      (reason === 'enrollment_agent' && isGuest(localAgentSubject)))
  );
}

export type ServerReconcileResult =
  | { ok: true; expectedOrigin?: string }
  | { ok: false; expectedOrigin: string };

/**
 * Returns the node actually hosting the active drive: per the signed-in
 * account's enrollments, else per the account service's answer for the drive
 * itself (`GET /drives/host`), since a member of a drive someone else hosts
 * has no enrollment of their own. Without a Managed session it asks only
 * while signing in (`signingIn`), so opening the app contacts nobody.
 *
 * This exists because `serverUrl` is a single client-side setting (see
 * `Store.setServerUrl`) that isn't derived from a drive's `did:` subject —
 * once the app is served from a fixed origin instead of the node's own
 * domain, nothing else keeps it pointed at the right node across a fresh
 * device (no stored value yet) or a drive migration (stored value goes
 * stale). `enrollment.http_origin` is the source of truth for "where does
 * this drive actually live right now."
 *
 * Never on the desktop app: it reads every drive through its own node, which
 * syncs with the cloud node itself. Pointing the app at the cloud node made
 * every other drive, held only by this device's node, read as "not found".
 */
async function resolveHostedDriveOrigin(
  currentDriveSubject: string | undefined,
  signingIn = false,
): Promise<string | undefined> {
  if (isRunningInTauri()) return undefined;

  const managedAccount = await getManagedAccount().catch(() => null);
  const fromAccount = managedAccount
    ? await accountHostedDriveOrigin(currentDriveSubject)
    : undefined;

  if (fromAccount) return fromAccount;

  // Hosting belongs to the drive, not to whoever pays for it. Ask about the
  // drive in view only, never about the saved-drive list.
  const api = hasManagedApi() ? getManagedApiBase() : '';

  if (!currentDriveSubject || !api || !(managedAccount || signingIn)) {
    return undefined;
  }

  return sharedHost(api, currentDriveSubject).catch(() => undefined);
}

/** The node this account's own enrollments put the drive on. */
async function accountHostedDriveOrigin(
  currentDriveSubject: string | undefined,
): Promise<string | undefined> {
  const enrollments = await getManagedEnrollments().catch(
    () => [] as ManagedEnrollmentSummary[],
  );

  return enrolledDriveOrigin(enrollments, currentDriveSubject);
}

/** The node that `enrollments` say serves the drive. */
export function enrolledDriveOrigin(
  enrollments: ManagedEnrollmentSummary[],
  currentDriveSubject: string | undefined,
): string | undefined {
  const withOrigin = enrollments.filter(
    // A placement is not a hosted copy. Keep the source until the node
    // reports data, including after an interrupted setup. Only statuses the
    // node serves count: a Suspended (or unknown) enrollment is off the node's
    // allowlist, and pointing the drive at it gets every write refused.
    e =>
      (e.status === /* @wc-ignore */ 'Active' ||
        e.status === /* @wc-ignore */ 'Error') &&
      e.resource_count !== 0 &&
      e.http_origin,
  );

  // Match by the drive currently in view; with no drive in view yet, only
  // resolve when there's exactly one candidate — with several, guessing
  // wrong is worse than waiting for a drive subject to disambiguate.
  const match = currentDriveSubject
    ? withOrigin.find(
        e =>
          canonicalizeScheme(e.drive_subject) ===
          canonicalizeScheme(currentDriveSubject),
      )
    : withOrigin.length === 1
      ? withOrigin[0]
      : undefined;

  if (!match?.http_origin) return undefined;

  try {
    const url = new URL(match.http_origin);

    return ['http:', 'https:'].includes(url.protocol) ? url.origin : undefined;
  } catch {
    return undefined;
  }
}

/** Connect before sign-in checks data, rather than waiting for the app gate. */
export async function connectHostedDrive(
  store: DriveConnectionStore,
  drive: string,
  persistServer: (url: string) => void,
  lookupTimeoutMs = 8_000,
): Promise<boolean> {
  if (store.isUnhostedDrive(drive)) return false;
  if (isRunningInTauri()) return connectDesktopHome(store, drive);

  // Only race the read: a late lookup must never switch an already restored session.
  const origin = await withDeadline(
    resolveHostedDriveOrigin(drive, true),
    lookupTimeoutMs,
    undefined,
  );

  if (!origin || store.isUnhostedDrive(drive)) return false;

  store.setDriveServer(drive, origin);
  store.setServerUrl(origin);
  persistServer(origin);
  // Let the first resource/query use WS; HTTP remains available if WS cannot connect.
  await store.waitForServerConnected(3_000);

  return true;
}

export async function evaluateServerReconciliation(
  currentServerUrl: string,
  currentDriveSubject: string | undefined,
  knownServer?: string,
): Promise<ServerReconcileResult> {
  if (isRunningInTauri()) return { ok: true };

  // A placement can change. If the directory has no answer, keep the host
  // verified for this drive, even after visiting a drive on another server.
  const origin =
    (await resolveHostedDriveOrigin(currentDriveSubject)) ?? knownServer;

  if (!origin) return { ok: true };

  let expectedOrigin: string;
  let actualOrigin: string;

  try {
    expectedOrigin = new URL(origin).origin;
    actualOrigin = new URL(currentServerUrl).origin;
  } catch {
    // A malformed URL on either side isn't this function's problem to fix.
    return { ok: true };
  }

  return { ok: expectedOrigin === actualOrigin, expectedOrigin };
}

/** Whether the account service is sure that it hosts `drive` nowhere. Not being
 * able to say throws; a placement that is off or not ready yet is a no. */
async function hostedByNobody(drive: string): Promise<boolean> {
  // The directory is only asked for someone who is signed in to the service.
  if (!(await getManagedAccount())) return true;

  const key = canonicalizeScheme(drive);
  const enrollments = await getManagedEnrollments(true);

  if (
    enrollments.some(
      e =>
        e.status !== 'Disabled' && canonicalizeScheme(e.drive_subject) === key,
    )
  )
    return false;

  return !(await sharedHost(getManagedApiBase(), drive));
}

/** What the copy on this device calls the drive. Read without loading it into
 * the store, where the server's refusal may stand. */
async function driveNameHere(
  store: Pick<Store, 'resources' | 'normalizeSubject' | 'getClientDb'>,
  drive: string,
): Promise<string | undefined> {
  const shown = store.resources
    .get(store.normalizeSubject(drive))
    ?.get(core.properties.name);
  if (shown) return shown;

  try {
    const copy = await store.getClientDb()?.getResource(drive);
    const name = copy && JSON.parse(copy)[core.properties.name];

    return typeof name === 'string' ? name : undefined;
  } catch {
    return undefined;
  }
}

/** A server this device has used, or the one that serves the app. */
const isKnownServer = (origin: string): boolean =>
  serverURLStorage.getKnownServers().includes(origin) ||
  (origin === window.location.origin && !isOriginWithoutNode(origin));

/**
 * Route a drive to the server its public record names, when the server it is
 * asked from says no: it can hold a leftover under the same id, or the person
 * came to it for another drive. Resolves whether the drive moved.
 *
 * A server that shows the drive's own genesis certificate is a host of it. When
 * it refuses the root, this person has a part of the drive or nothing: they are
 * in the right place. A leftover has no certificate that verifies.
 *
 * A refusal has to come from that server itself, now. The copy on this device
 * proves nothing about it, and silence is no refusal. A server this device does
 * not know is only used after the person says so: until then it gets no signed
 * request. Then it has to give this person the drive.
 */
export async function findRefusedDrive(
  store: Pick<
    Store,
    | 'getAgent'
    | 'getDrive'
    | 'getServerUrl'
    | 'getKnownDriveServer'
    | 'isUnhostedDrive'
    | 'fetchResourceFromServer'
    | 'setDriveServer'
    | 'setServerUrl'
    | 'resources'
    | 'normalizeSubject'
    | 'notifyError'
    | 'getClientDb'
  >,
  drive: string,
): Promise<boolean> {
  const agent = store.getAgent()?.subject;
  const current = store.getServerUrl();
  const known = store.getKnownDriveServer(drive);

  // Asked again before the switch: a late answer must not undo what the person
  // or a finished sync decided meanwhile.
  const mayMove = () =>
    !!agent &&
    agent === store.getAgent()?.subject &&
    drive === store.getDrive() &&
    !store.isUnhostedDrive(drive) &&
    current === store.getServerUrl() &&
    known === store.getKnownDriveServer(drive) &&
    !(
      known &&
      known === serverURLStorage.get() &&
      serverURLStorage.wasExplicitlyChosen()
    );

  if (isRunningInTauri() || !isAtomicIdentifier(drive) || !mayMove())
    return false;

  try {
    if (await serverServesGenesis(known ?? current, drive)) return false;

    let refusal = await rootErrorAt(store, known ?? current, drive);
    // The read went out unsigned if an answer without a version, such as that
    // of a gateway, made the server look too old for a signature. Its own
    // answer has corrected that.
    if (isUnauthorized(refusal))
      refusal = await rootErrorAt(store, known ?? current, drive);
    if (!isUnauthorized(refusal) && !isNotFound(refusal)) return false;
    if (!(await hostedByNobody(drive)) || !mayMove()) return false;
    const origin = await verifiedDriveOrigin(drive, known ?? current);
    if (!origin || !agent || !mayMove()) return false;

    const ask = !isKnownServer(origin);

    if (ask) {
      if (serverURLStorage.getDeclined(agent, drive).includes(origin))
        return false;

      const answer = await askDriveServer({
        drive,
        name: await driveNameHere(store, drive),
        agent,
        current,
        refusedBy: known ?? current,
        found: origin,
      });
      if (answer === 'no') serverURLStorage.decline(agent, drive, origin);
      if (answer !== 'yes' || !mayMove()) return false;
    }

    const refused = await rootErrorAt(store, origin, drive);
    if (!mayMove()) return false;

    if (refused) {
      if (ask)
        store.notifyError(
          new Error(
            `This drive could not be opened on ${serverLabel(origin)}.`,
          ),
        );

      return false;
    }

    // First the drive, so that its queued edits go along.
    store.setDriveServer(drive, origin);
    store.setServerUrl(origin);
    serverURLStorage.setBefore(origin, current);
    if (!serverURLStorage.wasExplicitlyChosen()) serverURLStorage.set(origin);
    serverURLStorage.addKnownServer(origin);

    // A reconnect only repeats reads that got no answer, not refused ones.
    if (store.resources.get(store.normalizeSubject(drive))?.error)
      await store.fetchResourceFromServer(drive, {
        noWebSocket: true,
        setLoading: true,
      });

    return true;
  } catch {
    return false;
  }
}

/**
 * The least a store needs to answer `localAgentIsDisposable`. Narrow so the
 * test can hand in a stub instead of a whole Store.
 */
export type AgentResourceReader = {
  getResource(subject: string): Promise<{
    error?: unknown;
    get(property: string): unknown;
  }>;
};

/**
 * What the device's agent has on it: a workspace (`some`), nothing (`none`,
 * an identity that never got one), or no answer because its
 * resource could not be read (`unknown`). Real accounts get a personal drive
 * during onboarding; guests never do.
 *
 * The reconcile gate needs all three: `unknown` must not be mistaken for
 * `none`, or an identity that is merely offline would be switched out with
 * its drives still on it.
 */
export async function localAgentWorkspace(
  store: AgentResourceReader,
  agentSubject: string,
): Promise<'some' | 'none' | 'unknown'> {
  try {
    const resource = await store.getResource(agentSubject);

    // An agent the server has never heard of is a guest that never made a
    // workspace, not one we failed to read: asking a node answered "not found".
    if (isNotFound(resource.error as Error | undefined)) return 'none';

    if (resource.error) return 'unknown';

    return resource.get(core.properties.personalDrive) ? 'some' : 'none';
  } catch {
    return 'unknown';
  }
}

/**
 * Whether the device's agent is one nobody would miss: an identity that never
 * got a workspace. A failed read is not disposable: it
 * does not establish that the identity has no workspace.
 */
export async function localAgentIsDisposable(
  store: AgentResourceReader,
  agentSubject: string,
): Promise<boolean> {
  // Native first launch and account recovery can race the local node.
  return (await localAgentWorkspace(store, agentSubject)) === 'none';
}

export function shortDid(subject: string): string {
  if (subject.length <= 28) return subject;

  return `${subject.slice(0, 18)}…${subject.slice(-8)}`;
}
