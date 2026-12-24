import { useEffect, useRef, useState, type JSX } from 'react';
import toast from 'react-hot-toast';
import { styled } from 'styled-components';
import {
  core,
  server,
  useCurrentAgent,
  useResource,
  useStore,
  useString,
  useTitle,
} from '@tomic/react';
import { Button } from '@tomic/ui/components/Button';
import { WarningBlock } from '@tomic/ui/components/WarningBlock';
import { Dialog } from '@tomic/resource-ui/components/Dialog/index';
import { sameDrive } from '../../helpers/driveSubjects';
import { sendShareInvites } from '../../helpers/managed/shareInvites';
import { savePendingInvites } from '../../helpers/pendingInvites';
import {
  addTaskInvite,
  removeTaskInvite,
  taskInviteFor,
} from '../../helpers/tasks/inviteTask';
import { useHasManagedAccount } from '../../hooks/useHasManagedAccount';
import { usePrivateDrive } from '../../hooks/usePrivateDrive';
import { ErrorLook } from '../ErrorLook';
import { HostingHint } from '../HostingHint';
import { copyInviteLink } from '../Share/copyInviteLink';
import { useCreateInviteLink } from '../Share/useCreateInviteLink';
import { describeEditorSeats, useEditorSeats } from '../Share/useEditorSeats';
import type { SharedTarget } from './useInviteTarget';

/**
 * Says what inviting `email` to a task does, before anything happens: nothing
 * is made, saved or sent until the primary button is pressed. Then the task
 * remembers the invite, and accepting it assigns the task.
 */
export function InviteByEmail({
  email,
  subject,
  drive,
  invite: { kind, target },
  replace,
  onBack,
  onDone,
}: {
  email: string;
  subject: string;
  /** The drive the task is in. */
  drive: string;
  invite: SharedTarget;
  replace?: string;
  onBack: () => void;
  onDone: () => void;
}): JSX.Element {
  const store = useStore();
  const [agent] = useCurrentAgent();
  const profile = useResource(agent?.subject);
  const [inviterName] = useString(profile, core.properties.name);
  const { privateDrive } = usePrivateDrive();
  const task = useResource(subject);
  const [title] = useTitle(task);
  const [targetTitle] = useTitle(target);
  const canMail = useHasManagedAccount() === true;
  const seats = useEditorSeats(target);
  const createInviteLink = useCreateInviteLink(target);
  const [link, setLink] = useState<string>();
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<Error>();
  const text = useRef<HTMLDivElement>(null);
  const wholeDrive = kind === 'drive';
  const isDrive = target.hasClasses(server.classes.drive);
  // Text of a thrown error is not translated, so it is not written there.
  const offline = 'This device is offline. Try again when it is connected.';

  // Not the button: the Enter that chose the address must not press it too.
  useEffect(() => text.current?.focus(), []);

  /** The link, once the task remembers it, and how to forget it again. */
  const prepare = async () => {
    // No server counts how many people joined a drive that has none.
    const made = await createInviteLink({
      write: true,
      maxUsages: wholeDrive ? undefined : 1,
    });
    // The address goes in the inviter's own drive, as in the Share dialog. Not
    // when the task is in that drive too: people it is shared with could read
    // it there. Without it the invite still works, and only reads "Invited".
    const [contact] =
      privateDrive && !sameDrive(drive, privateDrive)
        ? await savePendingInvites(
            store,
            privateDrive,
            target.subject,
            [email],
            'write',
          ).catch(() => [])
        : [];
    const entry = taskInviteFor(made, {
      by: agent!.subject!,
      at: Date.now(),
      contact,
      replaces: replace,
    });

    const undo = async () => {
      await removeTaskInvite(task, entry.id);
      if (contact) await (await store.getResource(contact)).destroy();
    };

    try {
      // Accepting reads the task from its server, so it has to be there.
      if ((await addTaskInvite(task, entry)) === 'offline' && !wholeDrive)
        throw new Error(offline);
    } catch (error) {
      await undo().catch(() => undefined);
      throw error;
    }

    return { link: made, undo };
  };

  const send = async () => {
    const prepared = await prepare();

    try {
      await sendShareInvites({
        emails: [email],
        link: prepared.link,
        title: targetTitle,
        write: true,
        inviterName: inviterName?.trim() || undefined,
        // The mail for a whole drive is an ordinary drive invitation.
        task: !isDrive,
      });
    } catch (error) {
      await prepared.undo().catch(e => store.notifyError(e as Error));
      throw error;
    }

    toast.success(`Invite sent to ${email}`);
    onDone();
  };

  const invite = async () => {
    if (busy) return;
    setBusy(true);
    setErr(undefined);

    try {
      if (canMail) await send();
      else
        setLink(
          await copyInviteLink(async () => (await prepare()).link, 'write'),
        );
    } catch (error) {
      setErr(error as Error);
    }

    setBusy(false);
  };

  if (link)
    return (
      <>
        <Dialog.Title>
          <h1>Send the link</h1>
        </Dialog.Title>
        <Dialog.Content>
          <Text>
            <p>
              Send this link to <Address>{email}</Address> yourself. They are
              assigned once they open it and accept.
            </p>
            <Link
              readOnly
              rows={3}
              value={link}
              aria-label='Invite link'
              data-testid='task-invite-link'
              onFocus={e => e.currentTarget.select()}
            />
          </Text>
        </Dialog.Content>
        <Dialog.Actions>
          <Button onClick={onDone}>Done</Button>
        </Dialog.Actions>
      </>
    );

  return (
    <>
      <Dialog.Title>
        <h1>Invite by email</h1>
      </Dialog.Title>
      <Dialog.Content>
        <Text ref={text} tabIndex={-1} data-testid='assign-invite'>
          <p>
            You are about to invite <Address>{email}</Address> for “{title}”.
          </p>
          {wholeDrive && (
            <>
              <WarningBlock>
                <WarningBlock.Title>
                  They get to edit the whole drive “{targetTitle}”
                </WarningBlock.Title>
                <p>
                  Not only this task. This drive lives only on the devices of
                  its members, so it can only be shared as a whole.
                </p>
              </WarningBlock>
              <HostingHint
                reason='invited-people'
                drive={target.subject}
                driveName={targetTitle}
              />
            </>
          )}
          <ul>
            {!wholeDrive &&
              (isDrive ? (
                <li>
                  They can open and edit the whole drive “{targetTitle}”, with
                  everything in it.
                </li>
              ) : (
                <>
                  <li>
                    They can open and edit “{title}”, and everything inside it,
                    such as its comments.
                  </li>
                  <li>This gives them access to nothing else in the drive.</li>
                </>
              ))}
            <li>
              {wholeDrive
                ? 'Anyone with the link can join until it expires after 30 days.'
                : 'The invitation works for one person and expires after 30 days.'}
            </li>
            <li>
              {replace
                ? 'You stay assigned until they accept. Then they replace you.'
                : 'They are assigned once they accept.'}
            </li>
          </ul>
          {canMail && seats && <Muted>{describeEditorSeats(seats)}</Muted>}
          {!canMail && (
            <p>
              This app cannot send mail here, so you send them the link
              yourself.
            </p>
          )}
          <Muted>
            Is this person already in the drive? Go back and pick them by name
            instead.
          </Muted>
          {err && <ErrorLook>{err.message}</ErrorLook>}
        </Text>
      </Dialog.Content>
      <Dialog.Actions>
        <BackButton subtle onClick={onBack} disabled={busy}>
          Back
        </BackButton>
        <Button
          onClick={invite}
          disabled={busy}
          loading={busy ? 'Preparing invite…' : undefined}
          data-testid='assign-invite-confirm'
        >
          {canMail
            ? wholeDrive
              ? 'Share the drive and send invite'
              : 'Send invite'
            : wholeDrive
              ? 'Share the drive and copy link'
              : 'Copy invite link'}
        </Button>
      </Dialog.Actions>
    </>
  );
}

const Text = styled.div`
  min-width: min(26rem, 80vw);
  overflow-wrap: anywhere;
  outline: none;

  & > * {
    margin-block: 0 0.9rem;
  }
  ul {
    padding-inline-start: 1.2rem;
  }
  li + li {
    margin-top: 0.35rem;
  }
`;

/** Keeps its word whole next to a long label on a phone. */
const BackButton = styled(Button)`
  flex-shrink: 0;
`;

const Address = styled.strong`
  overflow-wrap: anywhere;
`;

const Muted = styled.p`
  font-size: 0.9em;
  color: ${p => p.theme.colors.textLight};
`;

const Link = styled.textarea`
  display: block;
  width: 100%;
  padding: 0.5rem;
  border: 1px solid ${p => p.theme.colors.bg2};
  border-radius: ${p => p.theme.radius};
  background: ${p => p.theme.colors.bg1};
  color: ${p => p.theme.colors.text};
  font: inherit;
  font-size: 0.85rem;
  word-break: break-all;
  resize: none;
`;
