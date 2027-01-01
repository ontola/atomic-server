import { signInAccountWithAgent } from '../helpers/managed/agentSession';
import React, { useCallback, useEffect, useRef, useState } from 'react';
import { useDrive, useStore, type Store } from '@tomic/react';
import { useLocation, useNavigate } from '@tanstack/react-router';
import * as Sentry from '@sentry/react';
import { useSettings } from '../helpers/AppSettings';
import { isRunningInTauri } from '../helpers/tauri';
import { serverURLStorage } from '../helpers/serverURLStorage';
import { endAccountSession } from '../helpers/managed/signOut';
import { archiveStoredAgent } from '../helpers/agentStorage';
import {
  evaluateIdentityReconciliation,
  evaluateServerReconciliation,
  findRefusedDrive,
  linkAgentToAccount,
  localAgentWorkspace,
  needsIdentityChoice,
  PRODUCT_NAME,
  readManagedAccountBinding,
  sameAgent,
  syncDeviceDirectory,
  writeManagedAccountBinding,
} from '../helpers/managed';
import { ensureAccountBackup } from '../helpers/managed/recovery';
import {
  backUpOwnDrives,
  ensureVaultBackup,
} from '../helpers/managed/vaultAutoBackup';
import { applyPendingDriveHandover } from '../helpers/managed/driveHandover';
import { importDriveCarryOver } from '../helpers/managed/driveCarryOver';
import { handOverFrom } from '../helpers/bringAlong';
import { onManagedSessionChanged } from '../helpers/managed/session';
import { useKeptAccounts } from '../hooks/useKeptAccounts';
import { paths } from '../routes/paths';
import { DriveServerQuestionHost } from './DriveServerQuestion/DriveServerQuestionHost';
import { Button } from '@tomic/ui/components/Button';
import {
  ErrorText,
  Page,
  Subtitle,
  Title,
  Shell,
} from '../views/getting-started/chrome';

type GateProps = {
  children: React.ReactNode;
};

/** The account whose identity could not take over without losing drives. */
type Conflict = {
  managedAccountEmail: string;
  /** This browser's identity, still active. */
  from: string;
  /** The account's identity. */
  to: string;
  /**
   * Whether its workspace can be brought into the account: only an identity
   * that never hosted anything, like a guest started with Get started. A hosted or synced drive
   * has an enrollment tied to `from` that the account cannot take over from
   * here.
   */
  canBringAlong: boolean;
  /**
   * The account is linked to `to`, but holds no backup that opens it. Then
   * `from` can also become the account's identity, when the person says so.
   */
  notSaved?: boolean;
};

/**
 * Keep `from`'s key on this device before the switch, without handing its
 * drives to anyone. False when that failed, reported like a failed handover.
 */
async function archiveOrReport(from: string): Promise<boolean> {
  try {
    await archiveStoredAgent(from);

    return true;
  } catch (error) {
    Sentry.captureException(
      new Error('keeping the previous identity failed; asking instead', {
        cause: error,
      }),
      { tags: { flow: 'identity-reconcile' } },
    );

    return false;
  }
}

/**
 * Hand `from`'s drives to `to` before the switch (see `driveHandover.ts`).
 * False when that failed, reported: the one case the gate still asks about.
 * Outside the component, where the React Compiler handles try/catch.
 */
async function handOverOrReport(
  store: Store,
  from: string,
  to: string,
): Promise<boolean> {
  try {
    await handOverFrom(store, from, to);

    return true;
  } catch (error) {
    Sentry.captureException(
      new Error(
        'drive handover to the account identity failed; asking instead',
        {
          cause: error,
        },
      ),
      { tags: { flow: 'identity-reconcile' } },
    );

    return false;
  }
}

/**
 * Tell the account which identity it uses, and once it has adopted it, make
 * sure the account holds a backup of it: without one a later sign-in has
 * nothing to unlock. Then back up its personal drive in Cloud Vault. The order matters, the control plane refuses to link an
 * agent that belongs to another account, and a backup is only stored for an
 * identity the account has adopted. Outside the component: fire-and-forget,
 * never throws.
 */
async function linkAndBackUp(
  store: Store,
  email: string | undefined,
  replace: boolean,
): Promise<void> {
  const agent = store.getAgent() ?? undefined;
  const outcome = await linkAgentToAccount(agent, replace);

  if (outcome !== 'linked' && outcome !== 'already_linked') return;

  const subject = agent?.subject;

  // Signed out or switched while linking: nothing here is about them.
  if (store.getAgent()?.subject !== subject) return;

  // Only now: a binding for a refused link would claim an identity the account
  // does not have.
  if (email && subject) writeManagedAccountBinding(email, subject);
  // The drive in view can belong to someone else. The own-drive scan
  // below resolves the personal drive if this agent has no stored hint.
  const personalDrive = agent?.privateDrive;
  const backup = await ensureAccountBackup(agent, personalDrive);

  // Cloud Vault comes with every account: back the personal drive up now, as
  // portal onboarding does for the drive it makes, so a guest who registers
  // finds their drive on their next device. Idempotent and never throws.
  if (store.getAgent()?.subject !== subject) return;

  if (personalDrive) {
    await ensureVaultBackup(store, personalDrive).catch(() => undefined);
  }

  // Identities from before the sealed copy have nothing to back up.
  if (backup === 'no-secret' && subject && store.isUnhostedDrive(subject)) {
    Sentry.captureMessage('a guest identity has no secret to back up', {
      tags: { flow: 'account-backup' },
    });
  }

  // The account has adopted this identity, so its free Cloud Vault turns on
  // now, not at the watcher's next pass: a guest who registers from "Save
  // your work" expects the work, not only the identity, on the next browser.
  // Once per identity and session; the watcher retries what this misses.
  if (agent && subject && !vaultStarted.has(subject)) {
    vaultStarted.add(subject);
    await backUpOwnDrives(store, agent);
  }
}

/** How long the first check waits for the account before the app shows. */
const ACCOUNT_WAIT_MS = 4000;

/** Identities whose drives this session already backed up after adoption. */
const vaultStarted = new Set<string>();

/**
 * Keeps the device's Atomic agent aligned with the signed-in Managed Sync account
 * — silently. The agent layer is not surfaced to a user who only thinks in
 * terms of their account (see the control-plane contract doc, decision
 * 2026-06-25).
 *
 * On a Managed Sync session whose account agent differs from the device agent:
 * - **Account has a restorable backup** (`recovery_agent`) → the account's
 *   identity wins: send the user to the welcome/recover flow ("unlock your
 *   data"), which replaces the local agent. When the local agent has (or may
 *   have) a workspace, first hand its drives to the account agent, copy
 *   its unhosted drives for the account's database, and keep its key on
 *   the device (see `driveHandover.ts`), so the switch loses nothing. Asking which identity to keep (2026-09-03) put a question about
 *   agents in front of people who only know their account.
 * - **Same, but the handover failed** → ask, as a last resort: switching now
 *   could lock a workspace away. For an identity that never hosted anything
 *   the first answer is to bring its workspace along after all (the same
 *   handover, tried again); switching without it and keeping this identity
 *   stay as fallbacks. A hosted or synced identity is only ever kept: its
 *   drives' enrollments are tied to it, and the account cannot re-enroll
 *   them from here.
 * - **Account is linked to another identity without a backup** → ask too:
 *   adopting this one would replace the account's own. Only the answer "use
 *   this one for my account" does.
 * - **The account service could not say** → change nothing, and look again
 *   at the next check.
 * - **Otherwise** → adopt this device's agent (bind it to the account) so it
 *   becomes the account's agent. No prompt, no logout.
 *
 * With no Managed session (self-hosted / unhosted), reconciliation is a no-op
 * and the agent is simply primary.
 */
export function IdentityReconcileGate({
  children,
}: GateProps): React.JSX.Element {
  const store = useStore();
  const [drive] = useDrive();
  const { agent } = useSettings();
  const { pathname } = useLocation();
  const navigate = useNavigate();
  const [checking, setChecking] = useState(true);
  const [conflict, setConflict] = useState<Conflict | null>(null);
  const [resolving, setResolving] = useState(false);
  const [bringing, setBringing] = useState(false);
  const [bringFailed, setBringFailed] = useState(false);
  const [linkFailed, setLinkFailed] = useState(false);
  const {
    accounts: keptAccounts,
    busy: switching,
    switchTo,
  } = useKeptAccounts();
  const isKept = (subject: string) =>
    keptAccounts.some(kept => sameAgent(kept.subject, subject));
  const [reconcileAttempt, setReconcileAttempt] = useState(0);
  // Re-checks fire on every `agent?.subject` change (e.g. a device
  // creating/accepting-as a brand new local agent, not just managed-sync
  // sign-in/out). Blanking `children` on every one of those unmounts the
  // whole `<Outlet/>` subtree — including in-flight async flows lower down
  // (the invite accept dialog is one) — which is the opposite of "silent".
  // Only the very first check (initial mount) blanks the screen, matching
  // the doc comment's intent of not flashing the wrong agent; later
  // re-checks resolve in the background without disturbing the mounted UI.
  const hasCheckedOnceRef = useRef(false);
  // The check runs again on every page; one look per drive in view is enough.
  const lookedForRef = useRef<string | undefined>(undefined);

  // Identity setup owns its transition. Reconciling a half-created dev agent
  // can classify it as disposable and redirect before its drive is saved.
  const skip =
    pathname === paths.devDrive ||
    pathname === paths.welcome ||
    pathname.startsWith(`${paths.welcome}/`);

  const converge = useCallback(
    async (signal: AbortSignal) => {
      if (skip) {
        setChecking(false);
        hasCheckedOnceRef.current = true;

        return;
      }

      if (!hasCheckedOnceRef.current) {
        setChecking(true);
      }

      const localAgent =
        agent?.subject ?? store.getAgent()?.subject ?? undefined;
      // An old response must not undo a deliberate sign-in, lock, or navigation
      // into onboarding. Check after every await, including workspace discovery.
      const isCurrent = () =>
        !signal.aborted &&
        localAgent === (store.getAgent()?.subject ?? undefined);
      // One sign-in: an unlocked identity with no account session signs the
      // account in by itself, and the check runs again once it has. In the
      // background, so the app never waits on the account server for it.
      void signInAccountWithAgent(store.getAgent() ?? undefined).then(
        signedIn => {
          if (signedIn && isCurrent()) setReconcileAttempt(n => n + 1);
        },
      );
      // An account service that does not answer must not keep the page away:
      // one that answers with an error does not either. Only this wait is
      // limited. A late answer is still acted on, like any later check.
      const reveal = setTimeout(() => {
        if (!isCurrent()) return;
        setChecking(false);
        hasCheckedOnceRef.current = true;
      }, ACCOUNT_WAIT_MS);
      const result = await evaluateIdentityReconciliation(localAgent).finally(
        () => clearTimeout(reveal),
      );
      if (!isCurrent()) return;

      if (!result.ok && result.issue.reason === 'recovery_agent') {
        const { localAgentSubject: from, expectedAgentSubject: to } =
          result.issue;
        // Unknown counts as having a workspace: an agent that is merely
        // offline must not be switched out with its drives still on it.
        const workspace = from
          ? await localAgentWorkspace(store, from)
          : 'none';
        if (!isCurrent()) return;

        if (workspace !== 'none' && from && to) {
          // Only a guest's work (unhosted, from Get started) moves into the account. A guest has no
          // account of its own, so its drives belong to whoever is signing in
          // here. Any other identity may be someone else's on a shared
          // browser: its key is kept on this device and nothing is copied or
          // shared with the account.
          const canBringAlong = store.isUnhostedDrive(from);
          const handedOver = canBringAlong
            ? await handOverOrReport(store, from, to)
            : await archiveOrReport(from);
          if (!isCurrent()) return;

          if (!handedOver) {
            // Switching now could lock a workspace away. Render the question
            // instead of the app, so nothing is used as the wrong one meanwhile.
            setConflict({
              managedAccountEmail: result.issue.managedAccountEmail,
              from,
              to,
              canBringAlong,
            });

            return;
          }
        }

        // The account has a restorable identity. Unlock it via the recover flow;
        // it replaces the local agent. Keep `checking` true so we render nothing
        // during the redirect rather than flashing the app as the wrong agent.
        navigate({
          to: paths.welcome,
          search: {
            step: 'signin',
            return_to: pathname === paths.appSettings ? 'agent' : undefined,
          },
          replace: true,
        });

        return;
      }

      // The account has another identity, but holds no backup to unlock it
      // with. Adopting this one would replace the account's own identity, and
      // with it the way to its drives, so ask instead.
      if (needsIdentityChoice(result, s => store.isUnhostedDrive(s))) {
        setConflict({
          managedAccountEmail: result.issue.managedAccountEmail,
          from: result.issue.localAgentSubject,
          to: result.issue.expectedAgentSubject,
          canBringAlong: false,
          notSaved: true,
        });

        return;
      }

      // Could not look is not the same as nothing there: open the app, and
      // leave the account as it is until a later check gets an answer.
      const unknown = !result.ok && result.issue.reason === 'unknown';

      // The switch the handover above prepared has landed: import the
      // unhosted drives it carried over and list the drives it handed over
      // in the account's home. Fire-and-forget, like the device
      // directory below; it retries on the next check until it succeeds.
      if (localAgent)
        void applyPendingDriveHandover(store, localAgent, subject =>
          importDriveCarryOver(store, subject),
        );

      // Signed in, nothing disagrees, but no binding was written yet (the
      // account already knew this identity): record it, so "linked to an
      // account" reads the same everywhere.
      if (result.ok && result.managedAccount && localAgent) {
        if (!readManagedAccountBinding()) {
          writeManagedAccountBinding(result.managedAccount.email, localAgent);
        }
      }

      // Keep `serverUrl` pointed at the node actually hosting the active
      // drive — silently, like the agent check above. Needed once the app is
      // served from a fixed origin instead of the node's own domain: a fresh
      // device has no stored server yet, and a migrated drive's stored value
      // goes stale. See reconcile.ts for why this can't be derived from the
      // drive's `did:` subject directly.
      if (
        !isRunningInTauri() &&
        drive &&
        drive === store.getDrive() &&
        !store.isUnhostedDrive(drive)
      ) {
        const current = store.getServerUrl();
        const known = store.getKnownDriveServer(drive);
        const explicit = serverURLStorage.wasExplicitlyChosen();
        const { expectedOrigin } =
          explicit && known && known === serverURLStorage.get()
            ? { expectedOrigin: known }
            : await evaluateServerReconciliation(current, drive, known);
        if (!isCurrent()) return;

        // Nobody names a server for this drive: ask the one the app was on,
        // not the one that only the previous drive needed. A drive just made
        // on this one has its first edits waiting for it.
        const before = expectedOrigin
          ? undefined
          : serverURLStorage.getBefore(current);
        const route = before && store.routeOf(drive);
        const isQueuedHere =
          route && route.at === 'server' && route.url === current;
        const origin = expectedOrigin ?? (isQueuedHere ? undefined : before);

        if (
          origin &&
          drive === store.getDrive() &&
          !store.isUnhostedDrive(drive) &&
          current === store.getServerUrl() &&
          known === store.getKnownDriveServer(drive)
        ) {
          if (expectedOrigin) store.setDriveServer(drive, expectedOrigin);

          if (current !== origin) {
            store.setServerUrl(origin);
            if (!explicit) serverURLStorage.set(origin);
          }
        }

        // In the background, as it asks servers that can be slow. Not tied to
        // this check, which ends when the person goes to another page.
        const looking = JSON.stringify([localAgent, drive]);

        if (lookedForRef.current !== looking) {
          lookedForRef.current = looking;
          void findRefusedDrive(store, drive);
        }
      } else {
        lookedForRef.current = undefined;
      }

      // Announce this device to the account's device directory, seed KnownPeers
      // from it, and auto-connect the account's other devices with the active
      // drive (zero-scan pairing — no manual "Sync now"). Fire-and-forget:
      // routing hints only, must never delay or gate the app.
      void syncDeviceDirectory(store.getDrive(), store.getAgent());

      // Tell the account which identity it now uses, so services that only
      // see a signature (the integration proxy) can tell whose account it is.
      // Fire-and-forget too: it never throws, and tries once per session.
      // Adopts this device's agent when the account has none, without a word.
      // Its own backup is what lets an identity take back a link.
      if (!unknown) {
        const email = result.ok
          ? result.managedAccount?.email
          : result.issue.managedAccountEmail;
        void linkAndBackUp(
          store,
          email,
          result.ok && result.identity === 'backup',
        );
      }

      setConflict(null);
      setChecking(false);
      hasCheckedOnceRef.current = true;
    },
    [agent?.subject, drive, skip, store, navigate, pathname],
  );

  useEffect(() => {
    const controller = new AbortController();
    void converge(controller.signal);

    return () => controller.abort();
  }, [converge, reconcileAttempt]);

  // A sign-in that lands without a reload (passkey, email link, device link,
  // the Save your work dialog) is adopted at once, not at the next page load.
  useEffect(
    () => onManagedSessionChanged(() => setReconcileAttempt(n => n + 1)),
    [],
  );

  /** Use the account's identity. Kept on this device it opens right away, and
   * the one here is kept in its place; otherwise signing in brings it. */
  async function openAccountIdentity(current: Conflict) {
    if (isKept(current.to)) {
      if (await switchTo(current.to)) return;
    }

    switchToAccount();
  }

  /** Switch this browser to the account's identity: the recover flow does it. */
  function switchToAccount() {
    setConflict(null);
    setBringFailed(false);
    navigate({
      to: paths.welcome,
      search: {
        step: 'signin',
        return_to: pathname === paths.appSettings ? 'agent' : undefined,
      },
      replace: true,
    });
  }

  /**
   * Bring this browser's workspace into the account, then switch: while this
   * identity can still sign, give the account's identity write on every drive
   * it owns and list them for the account (`driveHandover.ts`). Old commits
   * keep their author; everything stays editable as the account.
   */
  async function bringAlong(current: Conflict) {
    setBringing(true);
    setBringFailed(false);

    try {
      // Still the identity the conflict was about: a grant signed by any
      // other would not be this workspace's owner speaking.
      const active = store.getAgent()?.subject;

      if (
        active &&
        sameAgent(active, current.from) &&
        (await handOverOrReport(store, current.from, current.to))
      ) {
        switchToAccount();

        return;
      }

      setBringFailed(true);
    } finally {
      setBringing(false);
    }
  }

  /** Make the identity that is here the account's own, instead of `to`. */
  async function makeAccountIdentity(current: Conflict) {
    setResolving(true);
    setLinkFailed(false);

    const active = store.getAgent() ?? undefined;
    const outcome =
      active?.subject && sameAgent(active.subject, current.from)
        ? await linkAgentToAccount(active, true)
        : 'failed';
    setResolving(false);

    if (outcome === 'linked' || outcome === 'already_linked') {
      setConflict(null);
      setReconcileAttempt(attempt => attempt + 1);
    } else {
      setLinkFailed(true);
    }
  }

  /**
   * Keep the identity that is here. The stale thing is then the portal
   * session — end it, as signing in with a secret already does when the two
   * disagree — and converge again, which now finds no account and lets the
   * local agent be primary.
   */
  async function keepLocal() {
    setResolving(true);

    try {
      await endAccountSession();
    } finally {
      setResolving(false);
      setConflict(null);
      setReconcileAttempt(attempt => attempt + 1);
    }
  }

  if (skip) {
    return (
      <>
        {children}
        <DriveServerQuestionHost onlySignIn />
      </>
    );
  }

  if (conflict) {
    return (
      <Shell>
        <Page data-testid='identity-conflict'>
          <Title>Choose an identity for this browser</Title>
          <Subtitle>
            This browser has an identity that is different from the one saved
            for {conflict.managedAccountEmail}. Choose which identity you want
            to use here.
          </Subtitle>
          {conflict.canBringAlong ? (
            <>
              <Button
                type='button'
                onClick={() => void bringAlong(conflict)}
                disabled={resolving || bringing || switching}
                data-testid='identity-conflict-bring'
              >
                {bringing
                  ? 'Bringing your workspace…'
                  : 'Bring this workspace into my account'}
              </Button>
              <Subtitle>
                Lets {conflict.managedAccountEmail} edit the drives made on this
                browser, then switches to that identity. Everything stays
                editable and is backed up with your account.
              </Subtitle>
              {bringFailed ? (
                <ErrorText role='alert'>
                  Your workspace could not be brought into your account. Try
                  again, or choose one of the options below.
                </ErrorText>
              ) : null}
            </>
          ) : null}
          <Button
            type='button'
            subtle={conflict.canBringAlong}
            onClick={() => void openAccountIdentity(conflict)}
            disabled={resolving || bringing || switching}
            data-testid='identity-conflict-switch'
          >
            Use the account identity
          </Button>
          {conflict.notSaved && !isKept(conflict.to) ? (
            <Subtitle>
              You need the secret of that identity, or a device that has it.
            </Subtitle>
          ) : (
            <Subtitle>
              Loads the identity saved for {conflict.managedAccountEmail}. You
              can still use this browser&apos;s current identity with its agent
              secret.
            </Subtitle>
          )}
          <Button
            type='button'
            subtle
            onClick={() => void keepLocal()}
            disabled={resolving || bringing || switching}
            data-testid='identity-conflict-keep'
          >
            {resolving ? 'Signing out…' : 'Keep this browser identity'}
          </Button>
          {/* prettier-ignore */}
          <Subtitle>
            Keeps the identity and data already on this browser, and signs
            you out of {PRODUCT_NAME}. This identity won&apos;t be backed up
            to {conflict.managedAccountEmail}.
          </Subtitle>
          {conflict.notSaved ? (
            <>
              <Button
                type='button'
                subtle
                onClick={() => void makeAccountIdentity(conflict)}
                disabled={resolving || bringing || switching}
                data-testid='identity-conflict-replace'
              >
                Use this browser identity for my account
              </Button>
              <Subtitle>
                Replaces the identity your account has now. Choose this only if
                the drives in this browser are the ones you want to keep.
              </Subtitle>
              {linkFailed ? (
                <ErrorText role='alert'>
                  Your account could not be changed. Try again.
                </ErrorText>
              ) : null}
            </>
          ) : null}
        </Page>
      </Shell>
    );
  }

  if (checking && !hasCheckedOnceRef.current) {
    return <></>;
  }

  return (
    <>
      {children}
      <DriveServerQuestionHost />
    </>
  );
}
