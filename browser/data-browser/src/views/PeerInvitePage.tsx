import { useEffect, useRef, useState } from 'react';
import { decodeBrowserInvite } from '@tomic/lib';
import { useStore } from '@tomic/react';
import { claimInvitedTask } from '../helpers/tasks/inviteTask';
import { listJoinedDrives } from '../helpers/joinedDrives';
import { useSettings } from '../helpers/AppSettings';
import { Button } from '@tomic/ui/components/Button';
import { Spinner } from '../components/Spinner';
import { ContainerNarrow } from '../components/Containers';
import { Column } from '@tomic/ui/components/Row';
import { ErrorLook } from '../components/ErrorLook';
import { getManagedPortalUrl } from '../helpers/managed/cloudSync';
import {
  automaticPeerRoom,
  nodeSyncsPeers,
  requirePeerSignalingUrl,
  askToEdit,
  savePeerLink,
  resumePeerLinks,
  peerLinkStatus,
  PEER_LINK_CHANGED,
} from '../helpers/browserPeerSync';

/** How long a join may sit without a peer before the page says so. Matches
 * `WebRtcPeer`'s own pairing timeout in @tomic/lib: past this point the dialer
 * has already given up once, and peer sync reports only "Waiting for a peer"
 * either way. The attempt keeps running; this is the page admitting it. */
const PAIRING_DEADLINE = 60_000;

/** How long an automatic join waits for local storage to open. */
const LOCAL_STORAGE_WAIT = 20_000;

/** How long after connecting to look for the task the invite is for. The drive
 * arrives in parts; a task that comes later is still assigned, but then the
 * drive opens instead (see `watchInvitedTasks`). */
const TASK_WAIT = 3_000;

/** How long opening the drive waits until it is on the person's list. Then it
 * opens anyway; `BrowserPeerWatcher` goes on trying. */
const LIST_WAIT = 5_000;

export function PeerInvitePage({ token }: { token: string }) {
  const store = useStore();
  const { agent, setDrive } = useSettings();
  const [status, setStatus] = useState('');
  const [ready, setReady] = useState(false);
  const [joining, setJoining] = useState(false);
  const [stalled, setStalled] = useState(false);
  const [error, setError] = useState<Error>();
  const [opening, setOpening] = useState(false);
  const joinedAt = useRef<number>(undefined);
  const readyAt = useRef<number>(undefined);
  const autoJoined = useRef(false);
  const autoOpened = useRef(false);
  let invite: ReturnType<typeof decodeBrowserInvite> | undefined;

  try {
    invite = decodeBrowserInvite(token);
  } catch {
    /* Render a safe error below. */
  }

  const drive = invite?.drive;
  // The inviter opening their own link on another device: nothing to accept.
  const ownInvite = !!agent && !!invite && agent.subject === invite.issuer;
  const asksToEdit = !!invite?.write && !ownInvite;
  useEffect(() => {
    const update = async () => {
      const current = drive ? peerLinkStatus(drive) : undefined;
      const here = drive ? store.resources.get(drive) : undefined;
      const connected =
        !!here?.isReady() &&
        !!current?.connected &&
        // Someone who could only read it has to join again to edit.
        (!asksToEdit || (await here.canWrite(agent?.subject))[0]);
      if (connected) readyAt.current ??= Date.now();
      setStatus(current?.text ?? '');
      setReady(connected);
      setStalled(
        !connected &&
          !!joinedAt.current &&
          Date.now() - joinedAt.current > PAIRING_DEADLINE,
      );
    };

    void update();
    window.addEventListener(PEER_LINK_CHANGED, update);
    const timer = setInterval(update, 500);

    return () => {
      clearInterval(timer);
      window.removeEventListener(PEER_LINK_CHANGED, update);
    };
  }, [agent, asksToEdit, drive, store]);

  const join = async () => {
    try {
      const checked = decodeBrowserInvite(token);
      const db = store.getClientDb();
      if (!store.getAgent() || !(db || nodeSyncsPeers()))
        throw new Error('Sign in and wait for local storage to be ready.');
      // Only a newly received drive is made unhosted. Existing server placement
      // belongs to its explicit hosting flow, not to invitation routing.
      // In the desktop app it goes to the app's own node.
      if (db && !(await db.getResourceWithSnapshot(checked.drive)).snapshot)
        store.registerUnhostedDrive(checked.drive);
      savePeerLink(store, {
        drive: checked.drive,
        room: await automaticPeerRoom(checked.drive),
        signalingUrl: requirePeerSignalingUrl(),
        expectedPeer: checked.issuer,
        invitation: token,
      });
      if (checked.write) askToEdit(store, checked.drive);
      resumePeerLinks(store);
      joinedAt.current = Date.now();
      setJoining(true);
      setStalled(false);
      setError(undefined);
    } catch (e) {
      setError(
        e instanceof Error ? e : new Error('Could not join this drive.'),
      );
    }
  };

  const open = async () => {
    if (!drive || opening) return;
    setOpening(true);
    // Opening loads the page again, which would cut this off halfway.
    const listed = Promise.race([
      listJoinedDrives(store, { atOnce: true }),
      new Promise(resolve => setTimeout(resolve, LIST_WAIT)),
    ]);
    const until = (readyAt.current ?? Date.now()) + TASK_WAIT;
    let task: string | undefined;

    try {
      while (!ownInvite) {
        task = await claimInvitedTask(store, token, { peer: true });
        if (task || Date.now() >= until) break;
        await new Promise(resolve => setTimeout(resolve, 250));
      }
    } catch (e) {
      // The drive opens anyway.
      store.notifyError(e as Error);
    }

    await listed;
    setDrive(drive);
    window.location.assign(
      `/app/show?${new URLSearchParams({ subject: task ?? drive })}`,
    );
  };

  useEffect(() => {
    if (!ownInvite || autoJoined.current) return;

    // Once per page, even if the effect runs again.
    autoJoined.current = true;

    void (async () => {
      // Local storage can be slow to open on a cold start, but not forever:
      // say so instead of spinning.
      if (
        !nodeSyncsPeers() &&
        !(await store.waitForClientDb(LOCAL_STORAGE_WAIT))
      ) {
        setError(
          new Error(
            'Local storage did not open. Reload the page to try again.',
          ),
        );

        return;
      }

      await join();
    })();
    // `join` only reads the token and the store.
    // oxlint-disable-next-line react-hooks/exhaustive-deps
  }, [ownInvite, store, token]);

  useEffect(() => {
    if (!ownInvite || !ready || autoOpened.current) return;
    autoOpened.current = true;
    void open();
    // oxlint-disable-next-line react-hooks/exhaustive-deps
  }, [ownInvite, ready]);

  const signIn = () => {
    const portal = getManagedPortalUrl();
    const url = portal
      ? new URL('/signin', portal)
      : new URL('/app/welcome', window.location.origin);
    url.searchParams.set('invite', token);
    window.location.assign(url.href);
  };

  return (
    <ContainerNarrow>
      <Column>
        <h1>
          {invite
            ? invite.write
              ? "You're invited to edit this drive"
              : "You're invited to view this drive"
            : 'Invitation unavailable'}
        </h1>
        {invite ? (
          <>
            <p>
              This drive lives on the devices of its members. The person who
              invited you needs to keep Atomic open while you join.
            </p>
            {!agent ? (
              <Button onClick={signIn}>Sign in to join</Button>
            ) : ready ? (
              <Button onClick={open} disabled={opening}>
                {opening ? 'Opening…' : 'Open drive'}
              </Button>
            ) : ownInvite ? (
              !error && <Spinner size='2.5rem' />
            ) : (
              <Button onClick={join} disabled={joining}>
                {joining ? 'Connecting…' : 'Join drive'}
              </Button>
            )}
            {joining && (
              <p role='status'>
                {stalled
                  ? 'This is taking longer than it should. The person who invited you needs to have Atomic open. Try again, or ask them for a new invitation.'
                  : status || 'Looking for the inviter’s device…'}
              </p>
            )}
            {joining && !ready && (
              <Button subtle onClick={join}>
                Retry
              </Button>
            )}
          </>
        ) : (
          <p>
            This invitation is invalid or has expired. Ask for a new invitation.
          </p>
        )}
        {error && <ErrorLook>{error.message}</ErrorLook>}
      </Column>
    </ContainerNarrow>
  );
}
