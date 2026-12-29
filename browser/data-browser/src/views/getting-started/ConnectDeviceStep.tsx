import { canonicalizeScheme, withDeadline } from '@tomic/lib';
import { DiscoverWorkspace } from './DiscoverWorkspace';
import React, {
  useCallback,
  useEffect,
  useEffectEvent,
  useRef,
  useState,
  type JSX,
} from 'react';
import { styled } from 'styled-components';
import { useStore } from '@tomic/react';
import { useDriveVault } from '../../helpers/managed/useDriveVault';
import {
  canRestoreVaultEnrollment,
  findVaultEnrollment,
  listVaultDrives,
  type VaultEnrollment,
} from '../../helpers/managed/vault';
import { restoreListedDrives } from '../../helpers/managed/vaultAutoBackup';
import { useDesktopDriveRoute } from '../../hooks/useDesktopDriveRoute';
import { sameDrive } from '../../helpers/driveSubjects';
import { canRestoreFromVault } from '../../components/Vault/VaultRestoreAction';
import { RestoringWorkspace } from '../../components/Vault/RestoreProgress';
import { getManagedAccountOrNull } from '../../helpers/managed/session';
import { canHoldProviderCookie } from '../../helpers/managed/deviceLink';
import { safePortalUrl } from '../../helpers/managed/api';
import { openExternal } from '../../helpers/openExternal';
import { PRODUCT_NAME } from '../../helpers/managed/product';
import { LinkProviderPanel } from '../../components/Vault/LinkProviderPanel';
import { Button } from '@tomic/ui/components/Button';
import { Column, Row } from '@tomic/ui/components/Row';
import { DatabaseBlockedNotice } from '../../components/DatabaseBlockedNotice';
import { PairingCode } from '../../components/PairingCode';
import { ConnectToDeviceForm } from '../../components/ConnectToDeviceForm';
import {
  InputStyled,
  InputWrapper,
} from '@tomic/ui/components/forms/InputStyles';
import { useOwnNodeDid } from '../../hooks/useOwnNodeDid';
import {
  usePairingFlow,
  type WorkspaceResult,
} from '../../components/pairing/PairingFlowProvider';
import { useSettings } from '../../helpers/AppSettings';
import { deviceHasDriveData } from '../../helpers/driveData';
import { isOnlyOnNode, nodeSyncsPeers } from '../../helpers/browserPeerSync';
import { accountHostsDrive } from '../../helpers/managed/arrivedDrive';
import { fetchPrivateDriveSubject } from '../../helpers/privateDrive';
import { fetchManagedInfo } from '../../helpers/managedServer';
import { normalizeServerUrl, serverLabel } from '../../helpers/serverUrl';
import { isRunningInTauri } from '../../helpers/tauri';
import {
  ButtonStack,
  ErrorText,
  FooterBar,
  Page,
  PillButton,
  Subtitle,
  Title,
} from './chrome';

/**
 * `/iroh-sync` answers as soon as the peer's push is imported, which is not the
 * same moment the drive becomes fetchable — and a paired peer may also deliver
 * it a beat later over the live connection. Checking once raced that and told
 * people their workspace wasn't there while it was landing.
 *
 * So poll, and poll long enough that giving up means something. The dialog
 * shows a spinner throughout, and a stated reason after.
 */
const DRIVE_WAIT_MS = 30_000;
const DRIVE_POLL_INTERVAL_MS = 1_000;

/** How often to look while a code is on screen, waiting for a scan to push. */
const WATCH_INTERVAL_MS = 3_000;

/** How long another open device gets to bring the drive before the screen says
 * that it could not be opened. It usually takes about three seconds. */
const FIRST_LOOK_MS = 8_000;

interface ConnectDeviceStepProps {
  /** The drive that should be here but isn't. Absent if none resolved. */
  drive?: string;
  /**
   * Why sign-in's own vault restore of `drive` came back empty-handed, in the
   * vault's words ("drive is not backed up", "the vault is empty", …). Shown
   * when there is nothing to restore, so the screen says which of the several
   * "no backup" situations this is instead of a generic shrug.
   */
  vaultReason?: string;
  /**
   * The control plane that keeps this account's backups, if the build or a
   * server has named one. Without it there is no vault to ask and no account
   * to sign in to, so the restore offer stays off the screen.
   */
  portalUrl: string | null;
  /** Retry opening the drive with the identity already unlocked on this device. */
  onRetry?: () => void;
  /** False once a restore ran here: a second one waits for a click. */
  autoRestore?: boolean;
  /** A restore started here, by itself or by hand, or it failed. */
  onRestoring?: (running: boolean) => void;
  /** Enter the app anyway, without its data. */
  onSkip: () => void;
  /** The drive's data arrived — open it. */
  onConnected: (drive: string) => void;
}

/**
 * The identity is unlocked, but opening the drive did not finish. A slow
 * account lookup can bring us here even for a hosted drive.
 *
 * A backup in Cloud Vault is restored without asking, once. The person only
 * chooses when there are several to choose from, or when it failed. The import
 * merges, so nothing this device already holds is overwritten. The exception
 * is a drive in the desktop app whose own server did not answer: that server may
 * hold newer data, so the step waits for it and keeps the backup under a fold.
 *
 * Both directions of the QR work, because a peer sync reconciles both ways:
 * scan the other device's code from here (phones have the camera), or let the
 * other device scan the code shown here (desktops don't). Either way this
 * device ends up holding the drive.
 *
 * A plain browser tab has no node of its own, so it shows the code of the
 * always-on device it reads from: scanning that from the device holding the
 * workspace syncs it there, and this reads it from there. Same code, same
 * component, as the Sync page — a person who has seen one has seen both.
 */
export function ConnectDeviceStep({
  drive,
  vaultReason,
  portalUrl,
  onRetry,
  autoRestore = true,
  onRestoring,
  onSkip,
  onConnected,
}: ConnectDeviceStepProps): JSX.Element {
  const store = useStore();
  const { agent, baseURL, setServer } = useSettings();
  const nodeDid = useOwnNodeDid();
  const isNode = isRunningInTauri();
  const startPairing = usePairingFlow();
  const [serverInput, setServerInput] = useState('');
  /**
   * The node another device should reach to put the workspace within this
   * browser's reach. A browser is not a node, so it shows the code of the
   * always-on device it reads from: scanning that syncs the workspace there,
   * and this reads it from there. Same code the Sync page shows.
   */
  const [reachableNodeDid, setReachableNodeDid] = useState<string>();

  /**
   * The drive we should open. Re-resolved rather than trusted: on a device that
   * held nothing, the agent's personal drive may only become knowable once the
   * agent resource itself has been pulled across.
   */
  const resolveDriveSubject = useCallback(async () => {
    return (
      drive ??
      (agent
        ? await fetchPrivateDriveSubject(store, agent).catch(() => undefined)
        : undefined)
    );
  }, [drive, agent, store]);

  /**
   * The same subject, in state, because asking the vault about a drive needs a
   * value during render rather than a promise.
   */
  const [vaultDrive, setVaultDrive] = useState<string | undefined>(drive);
  /** Backups of other drives than the missing one, for the person to pick. */
  const [choices, setChoices] = useState<VaultEnrollment[]>([]);
  const route = useDesktopDriveRoute(drive ?? '');
  const hosted = route === 'remote';
  /** Another part of this step is bringing the drive over, and opens it. */
  const [pairing, setPairing] = useState(false);
  const [fetching, setFetching] = useState(false);

  /**
   * Whether this client holds a session with the control plane; `undefined`
   * until asked. The vault is behind that session, so without one the screen
   * below cannot see the backup this device most likely came here for — and
   * the sign-in that just happened does not create one. A passkey or secret
   * proves the agent; the account is a separate login, and a browser that has
   * never visited the portal (or cleared its cookies) has none. That case used
   * to render as "your data is on another device" with no way to fix it.
   */
  const [hasSession, setHasSession] = useState<boolean>();

  /**
   * Bumped once the user has signed in or linked, so the vault lookup below
   * runs again without leaving the step.
   */
  const [sessionAttempt, setSessionAttempt] = useState(0);

  useEffect(() => {
    let cancelled = false;

    void (async () => {
      // A slow local node must not block discovery through the account.
      const [local, account] = await Promise.all([
        withDeadline(resolveDriveSubject(), 2_000, undefined),
        getManagedAccountOrNull({ fresh: sessionAttempt > 0 }),
      ]);

      if (cancelled) return;

      setVaultDrive(local);
      setHasSession(account !== null);

      // Nothing below can answer without a session; asking would only fail.
      if (account === null) return;

      // The control plane knows which drives this account has backed up, and
      // asking it matters in two cases. With no drive name at all: a device
      // holding nothing may have no server to derive one from — the desktop
      // and Android apps embed their own, empty one — and without this the
      // restore offer never appears on exactly the device that needs it. With
      // a name: the key-derived drive is only the *default* home. An account
      // whose data lives in another drive (made before the derived scheme, or
      // made by hand) has that one backed up and the derived one enrolled but
      // empty, and asking about the empty one says "nothing to restore" while
      // the backup sits one entry over.
      try {
        const enrolled = await listVaultDrives();

        if (cancelled) return;

        const mine = enrolled.filter(
          e =>
            canRestoreVaultEnrollment(e) &&
            (!agent ||
              !e.agent_subject ||
              (agent.subject &&
                canonicalizeScheme(e.agent_subject) ===
                  canonicalizeScheme(agent.subject))),
        );
        const named = local ? findVaultEnrollment(mine, local) : undefined;

        if (named?.last_backup_at) return;

        const backed = mine
          .filter(e => e.last_backup_at)
          .sort((a, b) => b.last_backup_at! - a.last_backup_at!);
        // Someone who followed a link to another drive did not ask for theirs.
        const wantsHome =
          !local || sameDrive(local, await store.privateDriveSubject());

        if (cancelled) return;

        if (backed.length === 1 && wantsHome)
          setVaultDrive(backed[0].drive_subject);
        else if (backed.length) setChoices(backed);
        else if (!local && mine[0]) setVaultDrive(mine[0].drive_subject);
      } catch {
        // No session, or no control plane at all. Nothing to offer, which the
        // panel renders as nothing rather than as an error.
      }
    })();

    return () => {
      cancelled = true;
    };
  }, [agent, resolveDriveSubject, sessionAttempt, store]);

  const vault = useDriveVault(vaultDrive ?? null);
  // Only offer this when there is something to restore. Backup being on with
  // nothing stored yet is a dead end, and an empty vault would return zero
  // resources and leave the screen looking like it failed.
  const hasBackup = canRestoreFromVault(vault);

  /**
   * The account session appeared (signed in on the portal in another tab, or
   * linked this device). Ask the control plane again, from here: the vault
   * lookup above and the hook's own status both answered "no session" and
   * nothing they watch changes when a cookie or a token does.
   */
  const refreshVault = vault.refresh;
  const sessionArrived = useCallback(() => {
    setSessionAttempt(n => n + 1);
    void refreshVault();
  }, [refreshVault]);

  useEffect(() => {
    window.addEventListener('online', sessionArrived);

    return () => window.removeEventListener('online', sessionArrived);
  }, [sessionArrived]);

  // Offered when the vault cannot be consulted for want of a session, and only
  // when there is somewhere to get one. Not shown once the session is there
  // and the vault simply has nothing — that is what `vaultReason` is for.
  const needsSession = hasSession === false && !!portalUrl;

  // Gone after Skip, while the restore runs on: it must not open the drive then.
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;

    return () => {
      mounted.current = false;
    };
  }, []);

  const [reopenError, setReopenError] = useState<string>();
  const restoreError = vault.error ?? reopenError;

  async function restoreFromVault() {
    if (!vaultDrive) return;

    onRestoring?.(true);
    setReopenError(undefined);

    try {
      // `restore` reports its own failure through `vault.error`.
      if (!(await vault.restore(undefined, { filesInBackground: true }))) {
        onRestoring?.(false);

        return;
      }

      // The other drives this workspace lists follow while it opens.
      void restoreListedDrives(store, vaultDrive);
      if (mounted.current) onConnected(vaultDrive);
    } catch (e) {
      onRestoring?.(false);
      setReopenError((e as Error).message);
    }
  }

  // Once per drive: a failure waits for "Try again" instead of looping.
  const autoRestored = useRef(new Set<string>());
  // As it was on arrival: it turns false as soon as the restore starts.
  const [onArrival] = useState(autoRestore);
  const chosen = choices.some(e => e.drive_subject === vaultDrive);
  const startsItself = onArrival || chosen;
  const startRestore = useEffectEvent(() => {
    if (!vaultDrive || autoRestored.current.has(vaultDrive)) return;

    autoRestored.current.add(vaultDrive);
    void restoreFromVault();
  });
  useEffect(() => {
    if (hasBackup && !hosted && startsItself) startRestore();
  }, [hasBackup, hosted, startsItself, vaultDrive]);

  // Picked from the list, and its backup is still being looked up.
  const picked = chosen && vault.status.state === 'loading';
  const restoring =
    vault.busy ||
    picked ||
    (hasBackup && !hosted && startsItself && !restoreError);

  /** One look — for the "did connecting a server fix this?" check below. */
  async function driveIsHere(): Promise<string | undefined> {
    const candidate = await resolveDriveSubject();

    if (!candidate) {
      return undefined;
    }

    return (await deviceHasDriveData(store, candidate, { refresh: true }))
      ? candidate
      : undefined;
  }

  /** The drive, once another device of this person brought it over a direct
   * connection (`BrowserPeerWatcher`). Looks on this device only. */
  async function driveCameFromPeer(): Promise<string | undefined> {
    const candidate = drive ?? (await store.privateDriveSubject());

    // In the desktop app it lands in the app's own node. A copy there may be
    // an old one of a drive that is on a server.
    if (nodeSyncsPeers()) {
      if (
        !isOnlyOnNode(store, candidate) ||
        (await accountHostsDrive(agent?.subject, candidate))
      )
        return undefined;

      return (await deviceHasDriveData(store, candidate, { refresh: true }))
        ? candidate
        : undefined;
    }

    const db = store.getClientDb();

    if (!db || !(await db.getResourceWithSnapshot(candidate)).snapshot)
      return undefined;

    return (await deviceHasDriveData(store, candidate)) ? candidate : undefined;
  }

  /** Wait for the drive to land, and say why when it doesn't. */
  async function awaitWorkspace(): Promise<WorkspaceResult> {
    const candidate = await resolveDriveSubject();

    if (!candidate) {
      return { ok: false, reason: 'unknown-drive' };
    }

    const deadline = Date.now() + DRIVE_WAIT_MS;

    while (true) {
      // The store cached a failed fetch of this drive a moment ago (that's how
      // we got here); ask the server again now that the sync has filled it in.
      if (await deviceHasDriveData(store, candidate, { refresh: true })) {
        return { ok: true, drive: candidate };
      }

      if (Date.now() >= deadline) {
        return { ok: false, reason: 'timeout' };
      }

      await new Promise(resolve => setTimeout(resolve, DRIVE_POLL_INTERVAL_MS));
    }
  }

  // Connecting a server is the browser's route out of here, and it can put the
  // drive back in reach. Notice that, rather than leaving the user on a screen
  // whose problem they just solved.
  useEffect(() => {
    if (isNode) {
      return;
    }

    let cancelled = false;

    void driveIsHere().then(arrived => {
      if (!cancelled && arrived) {
        onConnected(arrived);
      }
    });

    return () => {
      cancelled = true;
    };
  }, [baseURL]);

  useEffect(() => {
    if (isNode || !baseURL) return;

    let cancelled = false;

    void fetchManagedInfo(baseURL).then(info => {
      if (!cancelled && info.nodeId) setReachableNodeDid(info.nodeId);
    });

    return () => {
      cancelled = true;
    };
  }, [baseURL, isNode]);

  // A scan pushes from the other device, which changes nothing here to react
  // to — so watch. Without this the workspace lands and the screen sits there,
  // still asking for it. The same goes for a server that starts to answer, and
  // for a drive that another open device brings.
  const watching = isNode ? hosted : !!reachableNodeDid;
  // A failed restore can leave part of the drive in the app's own node, and
  // while its server is looked up that node is not the place to open it from.
  const fromPeer = !isNode || (route === 'default' && !restoreError);
  const [firstLook, setFirstLook] = useState(true);
  useEffect(() => {
    const timer = setTimeout(() => setFirstLook(false), FIRST_LOOK_MS);

    return () => clearTimeout(timer);
  }, []);
  const looking = firstLook && isNode && fromPeer && nodeSyncsPeers();
  const paused = restoring || pairing || fetching || !(watching || fromPeer);
  useEffect(() => {
    if (paused) return;

    let cancelled = false;

    const timer = setInterval(async () => {
      const arrived =
        (fromPeer
          ? await driveCameFromPeer().catch(() => undefined)
          : undefined) ?? (watching ? await driveIsHere() : undefined);

      if (!cancelled && arrived) {
        // A slow look can still be under way next to this one.
        cancelled = true;
        clearInterval(timer);
        onConnected(arrived);
      }
    }, WATCH_INTERVAL_MS);

    return () => {
      cancelled = true;
      clearInterval(timer);
    };
  }, [watching, fromPeer, paused]);

  function connectWithCode(code: string) {
    // The dialog owns the progress and the outcome from here: connect, then
    // wait for the workspace to actually land, then offer to open it.
    setPairing(true);
    startPairing(code, {
      drive,
      awaitWorkspace,
      onWorkspaceReady: onConnected,
      onClose: () => setPairing(false),
    });
  }

  const otherDeviceRoutes = isNode ? (
    <>
      {drive && (
        <DiscoverWorkspace
          key={drive}
          drive={drive}
          onConnected={onConnected}
          onFetching={setFetching}
        />
      )}
      <Section>
        <SectionTitle>Pair with another device</SectionTitle>
        <Explainer>
          Open <strong>Sync</strong> there and scan or paste its code here.
        </Explainer>
        <ConnectToDeviceForm onCode={connectWithCode} />
      </Section>

      {nodeDid && (
        <Section>
          <SectionTitle>…or let it scan this one</SectionTitle>
          <QrRow>
            <PairingCode nodeDid={nodeDid} />
          </QrRow>
        </Section>
      )}
    </>
  ) : (
    <>
      {reachableNodeDid && (
        <Section>
          <SectionTitle>Scan this from that device</SectionTitle>
          <Explainer>
            It syncs your workspace to {serverLabel(baseURL)}, which this
            browser reads from.
          </Explainer>
          <QrRow>
            <PairingCode nodeDid={reachableNodeDid} />
          </QrRow>
        </Section>
      )}

      <Section>
        <SectionTitle>
          {reachableNodeDid
            ? '…or read it from a server'
            : 'Connect a server that has it'}
        </SectionTitle>
        <form
          onSubmit={(e: React.FormEvent) => {
            e.preventDefault();

            const url = normalizeServerUrl(serverInput);

            if (url) setServer(url);
          }}
        >
          <Row gap='0.5rem'>
            <InputWrapper>
              <InputStyled
                autoComplete='off'
                placeholder='localhost:9883 or your-server.example'
                value={serverInput}
                onChange={(e: React.ChangeEvent<HTMLInputElement>) =>
                  setServerInput(e.target.value)
                }
              />
            </InputWrapper>
            <Button type='submit' subtle disabled={!serverInput.trim()}>
              Connect
            </Button>
          </Row>
        </form>
      </Section>
    </>
  );

  const skip = (
    <Button subtle type='button' onClick={onSkip}>
      Skip for now
    </Button>
  );

  if (restoring) {
    return (
      <RestoringWorkspace fraction={vault.restoreProgress}>
        {skip}
      </RestoringWorkspace>
    );
  }

  // A confirmed backup takes precedence, except over the drive's own server.
  // Otherwise a desktop user can retry the unlocked identity before linking
  // or pairing a device.
  const primary: 'restore' | 'session' | 'none' =
    (hasBackup || choices.length > 0) && !hosted
      ? 'restore'
      : needsSession
        ? 'session'
        : 'none';
  const retry = isNode && primary !== 'restore' ? onRetry : undefined;
  const provider = portalUrl ? serverLabel(portalUrl) : null;

  const title = {
    restore: hasBackup
      ? 'Your workspace could not be restored'
      : 'Which drive do you want to restore?',
    session: 'Bring your data back',
    none: 'Your data is on another device',
  }[primary];

  // The default line says the data stays where it was made, which is exactly
  // wrong for someone with an encrypted backup: theirs is in the vault,
  // sealed, and restorable right here. Telling them otherwise sends them
  // hunting for a device they may no longer have.
  const subtitle = {
    restore: hasBackup
      ? 'Your encrypted backup is still in Cloud Vault.'
      : 'The drive that should open here has no backup of its own. These encrypted backups are in your Cloud Vault.',
    session: `Your backup is kept by your ${PRODUCT_NAME} account. Sign in to it and it comes back here.`,
    none: 'Signing in restores who you are. Your workspace still lives on the device you made it with.',
  }[primary];

  const accountOffer = primary === 'session' && (
    <VaultOffer data-testid='vault-needs-session'>
      {canHoldProviderCookie(portalUrl) ? (
        <>
          <Button
            type='button'
            data-testid='vault-sign-in'
            onClick={() => {
              const portal = safePortalUrl(portalUrl);
              if (portal)
                void openExternal(new URL('/signin', portal).toString());
            }}
          >
            {`Sign in to ${PRODUCT_NAME}`}
          </Button>
          <TextButton type='button' onClick={sessionArrived}>
            I’ve signed in — check again
          </TextButton>
        </>
      ) : (
        <LinkProviderPanel
          compact
          portalUrl={portalUrl}
          onLinked={retry ?? sessionArrived}
        />
      )}
    </VaultOffer>
  );

  const restoreOffer = (
    <VaultOffer data-testid='vault-restore-offer'>
      {restoreError && <ErrorText role='alert'>{restoreError}</ErrorText>}
      {hasBackup && (
        <Button
          type='button'
          data-testid='vault-restore-now'
          onClick={restoreFromVault}
        >
          {restoreError ? 'Try again' : 'Restore from Cloud Vault'}
        </Button>
      )}
      {choices
        .filter(e => !hasBackup || e.drive_subject !== vaultDrive)
        .map(e => (
          <Button
            key={e.drive_subject}
            type='button'
            subtle={hasBackup}
            onClick={() => setVaultDrive(e.drive_subject)}
          >
            {e.drive_name || 'Unnamed drive'}
          </Button>
        ))}
    </VaultOffer>
  );

  return (
    <Page>
      <DatabaseBlockedNotice />
      {retry ? (
        <>
          <Title>
            {looking ? 'Looking for your drive…' : 'Couldn’t open your drive'}
          </Title>
          <Subtitle>
            {hosted
              ? 'Its server did not answer. The drive opens by itself as soon as it does.'
              : looking
                ? 'If one of your other devices has Atomic open, your drive comes from there and opens by itself.'
                : provider
                  ? `Your identity is unlocked on this device. Reconnect to ${provider} without entering your secret again.`
                  : 'Your identity is unlocked on this device. You can try again without entering your secret.'}
          </Subtitle>
          <ButtonStack>
            <PillButton type='button' onClick={() => retry()}>
              Try again
            </PillButton>
          </ButtonStack>
        </>
      ) : (
        <>
          <Title>{title}</Title>
          <Subtitle>{subtitle}</Subtitle>
        </>
      )}

      {/* The vault's own account of why there is nothing to restore. Five
              situations answer "no backup" — never enrolled, enrolled but
              never uploaded, … — and they want different fixes on the other
              device, so name it. */}
      {!retry && primary === 'none' && vaultReason && (
        <Explainer data-testid='vault-no-backup-reason'>
          Cloud Vault had nothing for this workspace: {vaultReason}.
        </Explainer>
      )}

      {!retry && accountOffer}

      {primary === 'restore' && restoreOffer}

      {isNode ? (
        <div>
          {hosted && hasBackup && (
            <RecoveryOption label='Restore a backup from Cloud Vault'>
              {restoreOffer}
            </RecoveryOption>
          )}
          {retry && accountOffer && (
            <RecoveryOption label={`Sign in to ${provider} another way`}>
              {accountOffer}
            </RecoveryOption>
          )}
          <RecoveryOption label='Use another device or server'>
            {otherDeviceRoutes}
          </RecoveryOption>
          {retry && vaultReason && (
            <RecoveryOption label='Cloud Vault details'>
              <Explainer data-testid='vault-no-backup-reason'>
                {vaultReason}
              </Explainer>
            </RecoveryOption>
          )}
        </div>
      ) : primary === 'none' ? (
        otherDeviceRoutes
      ) : (
        /* Demoted, not removed: still the answer for a workspace that was
               never backed up, or whose latest changes were made elsewhere. */
        <OtherRoutes>
          <OtherRoutesSummary>
            …or bring it over from another device
          </OtherRoutesSummary>
          {otherDeviceRoutes}
        </OtherRoutes>
      )}
      <FooterBar>{skip}</FooterBar>
    </Page>
  );
}

// A closed <details> still mounts its content. Defer the first mount so
// opening the recovery page never starts a peer search or another login.
function RecoveryOption({
  label,
  children,
}: React.PropsWithChildren<{ label: string }>) {
  const [opened, setOpened] = useState(false);

  return (
    <Option
      onToggle={event => {
        if (event.currentTarget.open) setOpened(true);
      }}
    >
      <summary>{label}</summary>
      {opened && <Column gap='1rem'>{children}</Column>}
    </Option>
  );
}

const Option = styled.details`
  border-top: 1px solid ${p => p.theme.colors.bg2};
  font-size: 0.9rem;
  summary {
    cursor: pointer;
    padding: 0.8rem 0;
    color: ${p => p.theme.colors.text};
  }
  summary:hover {
    color: ${p => p.theme.colors.main};
  }
  &[open] {
    padding-bottom: 1rem;
  }
`;

const Section = styled.section`
  display: flex;
  flex-direction: column;
`;

const SectionTitle = styled.h3`
  font-size: 1rem;
  margin: 0 0 0.3rem;
`;

const Explainer = styled.p`
  color: ${p => p.theme.colors.textLight};
  font-size: 0.85rem;
  margin: 0 0 0.6rem;
`;

const VaultOffer = styled.section`
  display: flex;
  flex-direction: column;
  gap: 0.6rem;
  padding: 0.5rem 0 0.25rem;
`;

/** A secondary action that should not compete with the one above it. */
const TextButton = styled.button`
  background: none;
  border: none;
  padding: 0;
  cursor: pointer;
  color: ${p => p.theme.colors.textLight};
  font-size: 0.85rem;
  text-decoration: underline;

  &:hover {
    color: ${p => p.theme.colors.text};
  }
`;

/**
 * The second-device routes, folded away when a vault restore is on offer.
 *
 * A `details` rather than state: it needs no JS, keyboard and screen-reader
 * behaviour come for free, and the content stays in the DOM so nothing about
 * it is actually hidden from someone looking for it.
 */
const OtherRoutes = styled.details`
  display: flex;
  flex-direction: column;
`;

const OtherRoutesSummary = styled.summary`
  cursor: pointer;
  color: ${p => p.theme.colors.textLight};
  font-size: 0.85rem;
  padding: 0.4rem 0;
  margin-bottom: 0.4rem;

  &:hover {
    color: ${p => p.theme.colors.text};
  }
`;

const QrRow = styled.div`
  display: flex;
  flex-direction: column;
  align-items: center;
  width: 100%;
  min-width: 0;
`;
