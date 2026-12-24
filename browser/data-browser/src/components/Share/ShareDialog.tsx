import React, {
  cloneElement,
  isValidElement,
  useCallback,
  useEffect,
  useRef,
  useState,
  type JSX,
} from 'react';
import {
  core,
  dataBrowser,
  server,
  urls,
  useArray,
  useCanWrite,
  useCurrentAgent,
  useResource,
  useResourceSnapshot,
  useStore,
  useString,
  useTitle,
  type Resource,
} from '@tomic/react';
import toast from 'react-hot-toast';
import { styled } from 'styled-components';
import { FaTriangleExclamation } from 'react-icons/fa6';

import { Dialog, useDialog } from '../Dialog';
import { Button } from '@tomic/ui/components/Button';
import { ErrorLook } from '../ErrorLook';
import { TeamProfileStep } from '../TeamProfileStep';
import {
  hasProfile,
  profileReviewedBefore,
  rememberProfileReviewed,
} from './profileReviewed';
import { useIsPrivateDrive } from '@hooks/useIsPrivateDrive';
import { useInheritedRights } from '../../routes/Share/useInheritedRights';
import { openCloudServerSales } from '../../helpers/openCloudServerSales';
import { getAccountServiceUrl } from '../../helpers/managed/cloudSync';
import { useHasManagedAccount } from '../../hooks/useHasManagedAccount';
import {
  accountAddress,
  getManagedAccount,
} from '../../helpers/managed/session';
import { useIsLinkedToAccount } from '@hooks/useIsLinkedToAccount';
import { isEmbedded } from '../../helpers/embedMode';
import { driveIsOnServer } from '../../embed/hostActions';
import { openSaveWorkDialog } from '../SaveWork/saveWorkDialogState';
import { sendShareInvites } from '../../helpers/managed/shareInvites';
import { EmailInviteInput, parseRecipients } from './EmailInviteInput';
import { describeEditorSeats, useEditorSeats } from './useEditorSeats';
import { PeopleWithAccess, effectiveRole } from './PeopleWithAccess';
import { ResourceLinkNavigationContext } from '@tomic/resource-ui/components/ResourceLinkNavigationContext';
import { CreateKeyDialog } from '../CreateKeyDialog';
import { PublicAccess } from './PublicAccess';
import { RoleSwitch, type ShareRole } from './RoleSelect';
import { grantShareAccess, useShareRights } from './useShareRights';
import { usePendingInvites } from './usePendingInvites';
import { useClassLabel } from './useClassLabel';
import { inviteLinkPrefix, useCreateInviteLink } from './useCreateInviteLink';
import { copyInviteLink, type CreateInviteLink } from './copyInviteLink';
import {
  UNLIMITED,
  UsageLimitField,
  parseMaxUsages,
  type UsageLimitState,
} from './UsageLimit';

export interface ShareDialogProps {
  subject: string;
  trigger: JSX.Element;
}

/**
 * Share a resource: invite people (by email on hosted Atomic, by link
 * everywhere), see and change who has access, and make it public.
 */
export function ShareDialog({
  subject,
  trigger,
}: ShareDialogProps): JSX.Element {
  const [dialogProps, show, close, isOpen] = useDialog();

  const triggerEl = trigger as React.ReactElement<{
    onClick?: (e: React.MouseEvent) => void;
  }>;
  const triggerWithOpen = isValidElement(trigger)
    ? cloneElement(triggerEl, {
        onClick: (e: React.MouseEvent) => {
          triggerEl.props.onClick?.(e);
          e.stopPropagation();
          show();
        },
      })
    : trigger;

  return (
    <>
      {triggerWithOpen}
      <Dialog {...dialogProps} width='38rem'>
        {isOpen && <ShareDialogBody subject={subject} onDone={close} />}
      </Dialog>
    </>
  );
}

/**
 * The same dialog, open from the moment it mounts, for a caller with no
 * trigger of its own: an app asking the host to share something it shows.
 * `onClosed` runs once the person closes it.
 */
export function OpenShareDialog({
  subject,
  onClosed,
}: {
  subject: string;
  onClosed: () => void;
}): JSX.Element {
  // Stable, so `show` keeps its identity and the effect below opens the
  // dialog once rather than again after every render.
  const onClosedRef = useRef(onClosed);
  useEffect(() => {
    onClosedRef.current = onClosed;
  });
  const bindShow = useCallback((open: boolean) => {
    if (!open) onClosedRef.current();
  }, []);
  const [dialogProps, show, close, isOpen] = useDialog({ bindShow });

  useEffect(() => {
    show();
  }, [show]);

  return (
    <Dialog {...dialogProps} width='38rem'>
      {isOpen && <ShareDialogBody subject={subject} onDone={close} />}
    </Dialog>
  );
}

function ShareDialogBody({
  subject,
  onDone,
}: {
  subject: string;
  onDone: () => void;
}): JSX.Element | null {
  const { resource } = useResourceSnapshot(subject);
  const canWrite = useCanWrite(resource);
  const [agent] = useCurrentAgent();
  const { resource: profile, ready: profileReady } = useResourceSnapshot(
    agent?.subject,
  );
  const [icon] = useString(profile, dataBrowser.properties.icon);
  const [profileName] = useString(profile, core.properties.name);
  const [profileReviewed, setProfileReviewed] = useState(() =>
    profileReviewedBefore(agent?.subject),
  );
  const classLabel = useClassLabel(resource);
  const [title] = useTitle(resource);

  // Inviting shows who you are to the people you invite, so the first time
  // someone shares they get to check their name and picture.
  if (
    canWrite &&
    agent?.subject &&
    !hasProfile(icon, profileName) &&
    !profileReviewed
  ) {
    if (!profileReady) return null;
    const agentSubject = agent.subject;

    return (
      <>
        <Dialog.Title>
          <ShareTitle>Share {title}</ShareTitle>
        </Dialog.Title>
        <Dialog.Content>
          <TeamProfileStep
            subject={agentSubject}
            onContinue={() => {
              rememberProfileReviewed(agentSubject);
              setProfileReviewed(true);
            }}
          />
        </Dialog.Content>
      </>
    );
  }

  return (
    <ShareOverview
      resource={resource}
      canWrite={canWrite}
      classLabel={classLabel}
      onDone={onDone}
    />
  );
}

function ShareOverview({
  resource,
  canWrite,
  classLabel,
  onDone,
}: {
  resource: Resource;
  canWrite: boolean;
  classLabel: string;
  onDone: () => void;
}): JSX.Element {
  const hasAccount = useHasManagedAccount() === true;
  const accountLinked = useIsLinkedToAccount();
  const isPrivateDrive = useIsPrivateDrive(resource.subject);
  const store = useStore();
  const isDrive = resource.hasClasses(server.classes.drive);
  const onlyOnDevices = useDriveOnlyOnDevices(resource.subject, isDrive);
  const isUnhostedDrive = canWrite && onlyOnDevices;
  const [agent] = useCurrentAgent();
  const [title] = useTitle(resource);
  const [rights, setRole] = useShareRights(resource);
  const inheritedRights = useInheritedRights(resource);
  const createInviteLink = useCreateInviteLink(resource);
  const editorSeats = useEditorSeats(resource);
  const pending = usePendingInvites(resource.subject);
  const agentDetail = useCurrentAgentDetail(agent?.subject, hasAccount);
  const agentResource = useResource(agent?.subject);
  const [agentName] = useTitle(agentResource);

  const [recipients, setRecipients] = useState<string[]>([]);
  const [draft, setDraft] = useState('');
  const [role, setRoleForInvite] = useState<ShareRole>('write');
  const [message, setMessage] = useState('');
  const [sending, setSending] = useState(false);
  const [err, setErr] = useState<Error>();

  const composing = canWrite && (recipients.length > 0 || draft.trim() !== '');
  const { agents, emails, invalid } = parseRecipients(
    [...recipients, draft.trim()],
    hasAccount,
  );

  const publicRight = rights.find(
    r => r.agentSubject === urls.instances.publicAgent,
  );
  // The switch has no "Can add". Any choice made with it clears that right.
  const publicLevel =
    publicRight?.role === 'write'
      ? 'write'
      : resource
            .getSubjects(core.properties.read)
            .includes(urls.instances.publicAgent)
        ? 'read'
        : 'off';
  const inheritedPublic = inheritedRights.find(
    r => r.agentSubject === urls.instances.publicAgent && (r.read || r.write),
  );

  const resetCompose = () => {
    setRecipients([]);
    setDraft('');
    setMessage('');
    setErr(undefined);
  };

  const handleSend = async () => {
    if (!composing || sending) return;

    if (invalid.length) {
      setErr(
        new Error(
          hasAccount
            ? 'Enter a valid email address or Atomic ID.'
            : 'Enter a valid Atomic ID.',
        ),
      );

      return;
    }

    setSending(true);
    setErr(undefined);

    try {
      if (agents.length) {
        const granted = await grantShareAccess(
          resource,
          agents,
          role,
          agent?.subject,
          inheritedRights,
        );

        if (!granted && !emails.length) {
          setErr(new Error('These people already have access.'));
          setSending(false);

          return;
        }

        if (granted) toast.success('Access granted.');

        // If mail delivery fails, only the emails still need to be retried.
        setRecipients(emails);
        setDraft('');
      }

      if (emails.length) {
        const link = await createInviteLink({ write: role === 'write' });
        await sendShareInvites({
          emails,
          link,
          title,
          write: role === 'write',
          inviterName: agentName,
          message: message.trim(),
        });
        // The invites are out; failing to note them must not read as a failed send.
        await pending
          .record(emails, role)
          .catch(error => store.notifyError(error as Error));
        toast.success(
          emails.length === 1
            ? `Invite sent to ${emails[0]}`
            : `Invite sent to ${emails.length} people`,
        );
      }

      resetCompose();
    } catch (e) {
      setErr(e as Error);
    }

    setSending(false);
  };

  return (
    <>
      <Dialog.Title>
        <ShareTitle>Share {title}</ShareTitle>
      </Dialog.Title>
      <Dialog.Content>
        <Stack>
          {isPrivateDrive && <PrivateDriveWarning />}
          {isUnhostedDrive && (
            <UnhostedDriveNotice
              subject={resource.subject}
              offerHosting={!!getAccountServiceUrl()}
              onDone={onDone}
            />
          )}
          {canWrite && (
            <EmailInviteInput
              recipients={recipients}
              onRecipientsChange={next => {
                setRecipients(next);
                setErr(undefined);
              }}
              allowEmail={hasAccount}
              draft={draft}
              onDraftChange={next => {
                setDraft(next);
                setErr(undefined);
              }}
              role={role}
              onRoleChange={setRoleForInvite}
              disabled={sending}
            />
          )}
          {canWrite && hasAccount && editorSeats && (
            <SeatsNote>{describeEditorSeats(editorSeats)}</SeatsNote>
          )}
          {canWrite && !hasAccount && !composing && (
            <InviteLinkField
              createInviteLink={createInviteLink}
              onCopied={pending.recordLink}
              canLimit={!onlyOnDevices}
            />
          )}
          {composing && agents.length > 0 && (
            <SeatsNote>
              People added by Atomic ID won't receive an email.
            </SeatsNote>
          )}
          {composing && hasAccount && emails.length > 0 && (
            <MessageField>
              <label htmlFor='share-invite-message'>
                <strong>Message</strong> <Optional>(optional)</Optional>
              </label>
              <textarea
                id='share-invite-message'
                rows={5}
                maxLength={2000}
                placeholder="Add a note for the people you're inviting"
                value={message}
                onChange={e => setMessage(e.target.value)}
                disabled={sending}
              />
            </MessageField>
          )}
          {!composing && (
            <>
              {/* Opening a profile closes the dialog behind it. */}
              <ResourceLinkNavigationContext.Provider value={onDone}>
                <PeopleWithAccess
                  rights={rights}
                  inheritedRights={inheritedRights}
                  currentAgent={agent?.subject}
                  currentRole={effectiveRole(
                    agent?.subject,
                    rights,
                    inheritedRights,
                    canWrite,
                  )}
                  currentAgentDetail={agentDetail}
                  onSetRole={canWrite ? setRole : undefined}
                  invites={pending.invites}
                  onRemoveInvite={pending.remove}
                />
              </ResourceLinkNavigationContext.Provider>
              <PublicAccess
                level={publicLevel}
                inherited={
                  inheritedPublic && {
                    level: inheritedPublic.write ? 'write' : 'read',
                    setIn: inheritedPublic.setIn,
                  }
                }
                classLabel={classLabel}
                onChange={
                  canWrite
                    ? level =>
                        setRole(
                          urls.instances.publicAgent,
                          level === 'off' ? 'remove' : level,
                        )
                    : undefined
                }
              />
            </>
          )}
          {err && <ErrorLook>{err.message}</ErrorLook>}
          {canWrite &&
            !hasAccount &&
            !accountLinked &&
            getAccountServiceUrl() && (
              <Button
                subtle
                onClick={() => {
                  onDone();
                  openSaveWorkDialog();
                }}
              >
                Register with email
              </Button>
            )}
        </Stack>
      </Dialog.Content>
      <Actions>
        {composing ? (
          <>
            <Button clean onClick={resetCompose} disabled={sending}>
              <CancelLabel>Cancel</CancelLabel>
            </Button>
            <Button
              onClick={handleSend}
              loading={sending ? 'Sending…' : undefined}
              data-test='share-send'
            >
              {agents.length || !hasAccount ? 'Share' : 'Send'}
            </Button>
          </>
        ) : (
          <>
            {canWrite && hasAccount && (
              <CopyInviteLinkSplit
                createInviteLink={createInviteLink}
                onCopied={pending.recordLink}
              />
            )}
            {canWrite && <CreateKeyDialog subtle target={resource.subject} />}
            <Spacer />
            <Button onClick={onDone}>Done</Button>
          </>
        )}
      </Actions>
    </>
  );
}

/** Hosted: a secondary way to invite, next to email. */
function CopyInviteLinkSplit({
  createInviteLink,
  onCopied,
}: {
  createInviteLink: CreateInviteLink;
  onCopied: (role: ShareRole) => Promise<void>;
}): JSX.Element {
  const [role, setRole] = useState<ShareRole>('read');
  const [busy, setBusy] = useState(false);

  const handleCopy = async () => {
    setBusy(true);

    try {
      await copyInviteLink(createInviteLink, role, undefined, onCopied);
    } catch (e) {
      toast.error((e as Error).message);
    }

    setBusy(false);
  };

  return (
    <Split>
      <SplitButton
        type='button'
        onClick={handleCopy}
        disabled={busy}
        aria-busy={busy}
      >
        Copy invite link
      </SplitButton>
      <RoleSwitch
        value={role}
        onChange={setRole}
        aria-label='Role for people who join with the link'
      />
    </Split>
  );
}

/**
 * Open source servers have no mail server, so the link is the invite. The
 * token is signed when it is first copied (and again when the role changes):
 * making one can link a local drive for peer sync, which opening the dialog
 * should not do on its own.
 */
function InviteLinkField({
  createInviteLink,
  onCopied,
  canLimit,
}: {
  createInviteLink: CreateInviteLink;
  onCopied: (role: ShareRole) => Promise<void>;
  /** Only a server can count how many people used the link. */
  canLimit: boolean;
}): JSX.Element {
  const store = useStore();
  const [role, setRole] = useState<ShareRole>('write');
  const [limit, setLimit] = useState<UsageLimitState>(UNLIMITED);
  const [link, setLink] = useState<string>();
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<Error>();

  const handleCopy = async () => {
    setBusy(true);
    setErr(undefined);

    try {
      const maxUsages = canLimit ? parseMaxUsages(limit) : undefined;
      setLink(
        await copyInviteLink(createInviteLink, role, maxUsages, onCopied),
      );
    } catch (e) {
      setErr(e as Error);
    }

    setBusy(false);
  };

  return (
    <>
      <LinkRow>
        <LinkBox>
          <LinkText
            data-test='invite-link'
            data-invite-link={link}
            $muted={!link}
            title={link}
          >
            {link ??
              (isEmbedded()
                ? 'Invite link'
                : inviteLinkPrefix(store.getServerUrl()))}
          </LinkText>
          <RoleSwitch
            value={role}
            onChange={r => {
              setRole(r);
              setLink(undefined);
            }}
            aria-label='Role for people who join with the link'
          />
        </LinkBox>
        <Button onClick={handleCopy} disabled={busy} data-test='copy-invite'>
          {busy ? 'Preparing invite…' : 'Copy invite link'}
        </Button>
      </LinkRow>
      {canLimit ? (
        <UsageLimitField
          limit={limit}
          onChange={next => {
            setLimit(next);
            setLink(undefined);
          }}
          disabled={busy}
        />
      ) : (
        <SeatsNote>
          Anyone with this link can join. It expires after 30 days.
        </SeatsNote>
      )}
      {err && <ErrorLook>{err.message}</ErrorLook>}
    </>
  );
}

/**
 * True for a drive no server hosts: people reach it only through a device
 * that has it open. The app knows this for its own drives, so ask it there.
 */
function useDriveOnlyOnDevices(subject: string, isDrive: boolean): boolean {
  const store = useStore();
  const [askedApp, setAskedApp] = useState(false);

  useEffect(() => {
    if (!isDrive || !isEmbedded()) return;
    let live = true;
    void driveIsOnServer(subject).then(on => live && setAskedApp(!on));

    return () => {
      live = false;
    };
  }, [subject, isDrive]);

  return isDrive && (askedApp || store.isUnhostedDrive(subject));
}

/**
 * What to show under your own name: your account email on hosted Atomic,
 * otherwise "Owner" when you can edit the drive this lives in.
 */
function useCurrentAgentDetail(
  agent: string | undefined,
  hasAccount: boolean,
): string | undefined {
  const store = useStore();
  const drive = useResource(store.getDrive());
  const [driveWriters] = useArray(drive, core.properties.write);
  const [email, setEmail] = useState<string>();

  useEffect(() => {
    if (!hasAccount) return;
    let cancelled = false;
    getManagedAccount()
      .then(
        account =>
          !cancelled && setEmail(account ? accountAddress(account) : undefined),
      )
      .catch(() => {
        /* The name alone is fine. */
      });

    return () => {
      cancelled = true;
    };
  }, [hasAccount]);

  if (email) return email;
  if (agent && driveWriters.includes(agent)) return 'Owner';

  return undefined;
}

function PrivateDriveWarning(): JSX.Element {
  return (
    <PrivateDriveWarningBox role='alert'>
      <FaTriangleExclamation />
      <span>
        This is your <strong>personal drive</strong>. Sharing it shares your
        drive list, favourites, notifications and AI chats along with it. To
        work with someone, make a drive for the work and share that instead.
      </span>
    </PrivateDriveWarningBox>
  );
}

function UnhostedDriveNotice({
  subject,
  offerHosting,
  onDone,
}: {
  subject: string;
  offerHosting: boolean;
  onDone: () => void;
}): JSX.Element {
  return (
    <PrivateDriveWarningBox role='note' data-test='unhosted-drive-notice'>
      <FaTriangleExclamation />
      <UnhostedBody>
        <span>
          This drive is not on a server. People you invite can open it only
          while one of your devices has Atomic open.
        </span>
        {offerHosting && <UpgradePitch subject={subject} onDone={onDone} />}
      </UnhostedBody>
    </PrivateDriveWarningBox>
  );
}

function UpgradePitch({
  subject,
  onDone,
}: {
  subject: string;
  onDone: () => void;
}): JSX.Element {
  const [name] = useString(useResource(subject), core.properties.name);

  return (
    <>
      <span>
        <strong>
          A Cloud Server keeps this drive online for everyone, so nobody has to
          keep a device on.
        </strong>
      </span>
      <UpgradeButton
        onClick={() => {
          onDone();
          void openCloudServerSales(subject, name);
        }}
      >
        Read more
      </UpgradeButton>
    </>
  );
}

/** Long names are cut off, not wrapped, so the close button keeps its place. */
const ShareTitle = styled.h1`
  margin: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
`;

const Stack = styled.div`
  display: flex;
  flex-direction: column;
  gap: 1.25rem;
  padding-top: 0.25rem;
`;

/** On phones the invite link and Done go on two rows instead of squeezing. */
const Actions = styled(Dialog.Actions)`
  flex-wrap: wrap;
  row-gap: 0.75rem;

  button {
    white-space: nowrap;
  }
`;

const Spacer = styled.span`
  flex: 1;
`;

const CancelLabel = styled.span`
  padding: 0.5rem 1rem;
  color: ${p => p.theme.colors.text};
  font-weight: 600;
`;

const MessageField = styled.div`
  display: flex;
  flex-direction: column;
  gap: 0.5rem;

  textarea {
    width: 100%;
    resize: vertical;
    min-height: 8rem;
    padding: 0.75rem 1rem;
    border: 1px solid ${p => p.theme.colors.bg2};
    border-radius: ${p => p.theme.radius};
    background-color: ${p => p.theme.colors.bg};
    color: ${p => p.theme.colors.text};
    font: inherit;
    outline: none;

    &:focus {
      border-color: ${p => p.theme.colors.main};
      box-shadow: 0 0 0 1px ${p => p.theme.colors.main};
    }

    &::placeholder {
      color: ${p => p.theme.colors.textLight};
    }
  }
`;

const SeatsNote = styled.p`
  margin: 0;
  font-size: 0.9em;
  color: ${p => p.theme.colors.textLight};
`;

const Optional = styled.span`
  color: ${p => p.theme.colors.textLight};
`;

const Split = styled.div`
  display: inline-flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 0.75rem;
`;

const SplitButton = styled.button`
  border: 1px solid ${p => p.theme.colors.bg2};
  border-radius: ${p => p.theme.radius};
  background: ${p => p.theme.colors.bg};
  color: ${p => p.theme.colors.text};
  font: inherit;
  padding: 0.5rem 1rem;
  cursor: pointer;

  &:hover:not(:disabled) {
    background: ${p => p.theme.colors.bg1};
  }

  &:disabled {
    cursor: progress;
    color: ${p => p.theme.colors.textLight};
  }
`;

const LinkRow = styled.div`
  display: flex;
  align-items: stretch;
  gap: 0.75rem;

  & > button {
    flex-shrink: 0;
  }

  @media (max-width: 500px) {
    flex-direction: column;
  }
`;

const LinkBox = styled.div`
  display: flex;
  align-items: center;
  gap: 0.5rem;
  flex: 1;
  min-width: 0;
  padding: 0.4rem 0.4rem 0.4rem 1rem;
  border: 1px solid ${p => p.theme.colors.bg2};
  border-radius: ${p => p.theme.radius};
`;

const LinkText = styled.span<{ $muted: boolean }>`
  flex: 1;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  color: ${p => (p.$muted ? p.theme.colors.textLight : p.theme.colors.text)};
  user-select: all;
`;

const UnhostedBody = styled.span`
  display: flex;
  flex-direction: column;
  align-items: flex-start;
  gap: 0.6rem;
  min-width: 0;
`;

const UpgradeButton = styled(Button)`
  max-width: 100%;
  white-space: normal;
  text-align: start;
`;

/**
 * Shown above the invite and the rights, not below them.
 *
 * By the time someone opens this dialog they have decided to share something;
 * a caution underneath the controls arrives after the decision. What makes it
 * work is naming what is actually in there — "private" alone reads as "not
 * shared yet", which is an invitation rather than a warning.
 */
const PrivateDriveWarningBox = styled.div`
  display: flex;
  align-items: flex-start;
  gap: 0.6rem;
  padding: 0.6rem 0.75rem;
  border: 1px solid ${p => p.theme.colors.alert};
  border-radius: ${p => p.theme.radius};
  background-color: ${p => p.theme.colors.bg1};
  color: ${p => p.theme.colors.text};

  svg {
    color: ${p => p.theme.colors.alert};
    flex-shrink: 0;
    margin-top: 0.2rem;
  }
`;
