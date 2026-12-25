import { useState, type JSX } from 'react';
import { styled } from 'styled-components';
import toast from 'react-hot-toast';
import { urls, useResource, useTitle } from '@tomic/react';
import { PresenceAvatarMenu } from '../Presence/PresenceAvatarMenu';
import { RoleSelect, roleLabel, type AccessRole } from './RoleSelect';
import type { DirectRight } from './useShareRights';
import type { MergedRight } from '../../routes/Share/useRights';
import { useClassLabel } from './useClassLabel';
import { useShareAgentName } from './useShareAgentName';
import { AtomicLink } from '@tomic/resource-ui/components/AtomicLink';
import { FaEnvelope, FaLink } from 'react-icons/fa6';
import type { PendingInvite } from '../../helpers/pendingInvites';

interface PeopleWithAccessProps {
  rights: DirectRight[];
  inheritedRights: MergedRight[];
  currentAgent?: string;
  /** Effective role of the current agent on this resource */
  currentRole?: AccessRole;
  /** Shown under the current agent's name, e.g. their account email */
  currentAgentDetail?: string;
  onSetRole?: (agent: string, role: AccessRole | 'remove') => Promise<void>;
  /** The viewer's own pending email invites, kept in their private drive */
  invites?: PendingInvite[];
  onRemoveInvite?: (subject: string) => Promise<void>;
}

/**
 * Everyone who can open the resource: people added here (with a role menu
 * when the viewer may change it), the viewer themself, and a summary of the
 * people who get in through a parent.
 */
export function PeopleWithAccess({
  rights,
  inheritedRights,
  currentAgent,
  currentRole,
  currentAgentDetail,
  onSetRole,
  invites = [],
  onRemoveInvite,
}: PeopleWithAccessProps): JSX.Element {
  const people = rights.filter(
    r =>
      r.agentSubject !== urls.instances.publicAgent &&
      r.agentSubject !== currentAgent,
  );
  const shown = new Set([...people.map(p => p.agentSubject), currentAgent]);
  const inheritedByParent = groupInherited(inheritedRights, shown);

  return (
    <section aria-labelledby='share-people-heading'>
      <Heading id='share-people-heading'>People with access</Heading>
      <List>
        {people.map(right => (
          <PersonRow
            key={right.agentSubject}
            agentSubject={right.agentSubject}
            control={
              onSetRole ? (
                <PersonRoleSelect right={right} onSetRole={onSetRole} />
              ) : (
                <StaticRole>{roleLabel(right.role)}</StaticRole>
              )
            }
          />
        ))}
        {currentAgent && currentRole && (
          <PersonRow
            agentSubject={currentAgent}
            isYou
            detail={currentAgentDetail}
            control={<StaticRole>{roleLabel(currentRole)}</StaticRole>}
          />
        )}
        {invites.map(invite => (
          <InviteRow key={invite.subject} data-test='share-invited'>
            <CountCircle aria-hidden>
              {invite.link ? <FaLink /> : <FaEnvelope />}
            </CountCircle>
            <Who>
              <Name>{invite.link ? 'Invite link' : invite.email}</Name>
              <BadgeLine>
                <InvitedBadge>
                  {invite.link
                    ? invite.sentAt
                      ? `Copied ${new Date(invite.sentAt).toLocaleDateString()}`
                      : 'Copied'
                    : 'Invited'}
                </InvitedBadge>
              </BadgeLine>
            </Who>
            <InviteControls>
              <StaticRole>{roleLabel(invite.role)}</StaticRole>
              {onRemoveInvite && (
                <ShowButton
                  type='button'
                  onClick={() =>
                    onRemoveInvite(invite.subject).catch(e =>
                      toast.error((e as Error).message),
                    )
                  }
                  aria-label={
                    invite.link
                      ? 'Remove invite link'
                      : `Remove invite for ${invite.email}`
                  }
                >
                  Remove
                </ShowButton>
              )}
            </InviteControls>
          </InviteRow>
        ))}
        {Array.from(inheritedByParent.entries()).map(([setIn, agents]) => (
          <InheritedGroup key={setIn} setIn={setIn} agents={agents} />
        ))}
      </List>
    </section>
  );
}

function PersonRoleSelect({
  right,
  onSetRole,
}: {
  right: DirectRight;
  onSetRole: (agent: string, role: AccessRole | 'remove') => Promise<void>;
}): JSX.Element {
  const name = useShareAgentName(right.agentSubject);
  const [busy, setBusy] = useState(false);

  const handleChange = async (role: AccessRole | 'remove') => {
    setBusy(true);

    try {
      await onSetRole(right.agentSubject, role);
    } catch (e) {
      toast.error((e as Error).message);
    }

    setBusy(false);
  };

  return (
    <RoleSelect<AccessRole>
      value={right.role}
      allowRemove
      disabled={busy}
      onChange={handleChange}
      aria-label={`Access for ${name}`}
    />
  );
}

interface PersonRowProps {
  agentSubject: string;
  isYou?: boolean;
  detail?: string;
  control?: React.ReactNode;
}

function PersonRow({
  agentSubject,
  isYou,
  detail,
  control,
}: PersonRowProps): JSX.Element {
  const name = useShareAgentName(agentSubject);

  return (
    <Row data-test='share-person'>
      <PresenceAvatarMenu
        agentSubject={agentSubject}
        size='2.6rem'
        chip={false}
      />
      <Who>
        <Name>
          <ProfileLink subject={agentSubject} clean title={agentSubject}>
            {name}
          </ProfileLink>
          {isYou && ' (you)'}
        </Name>
        {detail && <Detail>{detail}</Detail>}
      </Who>
      {control}
    </Row>
  );
}

function InheritedGroup({
  setIn,
  agents,
}: {
  setIn: string;
  agents: MergedRight[];
}): JSX.Element {
  const [open, setOpen] = useState(false);
  const parent = useResource(setIn);
  const [title] = useTitle(parent);
  const classLabel = useClassLabel(parent).toLowerCase();

  return (
    <>
      <Row>
        <CountCircle aria-hidden>+{agents.length}</CountCircle>
        <Who>
          <InheritedText>
            {agents.length} more through {classLabel} <strong>{title}</strong>
          </InheritedText>
        </Who>
        <ShowButton
          type='button'
          aria-expanded={open}
          onClick={() => setOpen(!open)}
        >
          {open ? 'Hide' : 'Show'}
        </ShowButton>
      </Row>
      {open &&
        agents.map(right => (
          <PersonRow
            key={right.agentSubject}
            agentSubject={right.agentSubject}
            control={<StaticRole>{roleLabel(inheritedRole(right))}</StaticRole>}
          />
        ))}
    </>
  );
}

function inheritedRole(right: MergedRight): AccessRole {
  return right.write ? 'write' : right.append ? 'append' : 'read';
}

/** Rights set on parents, per parent, leaving out people already listed. */
function groupInherited(
  inherited: MergedRight[],
  shown: Set<string | undefined>,
): Map<string, MergedRight[]> {
  const groups = new Map<string, MergedRight[]>();
  const seen = new Set<string>();

  for (const right of inherited) {
    if (
      right.agentSubject === urls.instances.publicAgent ||
      shown.has(right.agentSubject) ||
      seen.has(right.agentSubject) ||
      !(right.read || right.append || right.write)
    ) {
      continue;
    }

    seen.add(right.agentSubject);
    const group = groups.get(right.setIn) ?? [];
    group.push(right);
    groups.set(right.setIn, group);
  }

  return groups;
}

export function effectiveRole(
  agent: string | undefined,
  rights: DirectRight[],
  inherited: MergedRight[],
  canWrite: boolean,
): AccessRole | undefined {
  if (!agent) return undefined;
  if (canWrite) return 'write';

  const direct = rights.find(r => r.agentSubject === agent);

  if (direct) return direct.role;

  const parent = inherited.filter(r => r.agentSubject === agent);

  if (parent.some(r => r.write)) return 'write';
  if (parent.some(r => r.append)) return 'append';
  if (parent.some(r => r.read)) return 'read';

  return undefined;
}

const Heading = styled.h2`
  font-size: 1rem;
  font-weight: bold;
  margin: 0 0 0.4rem;
`;

const List = styled.div`
  display: flex;
  flex-direction: column;
`;

const Row = styled.div`
  display: flex;
  align-items: center;
  gap: 0.9rem;
  min-height: 3.6rem;
  padding-block: 0.3rem;
`;

/**
 * A pending invite on a phone: the icon and label on top, role and Remove on
 * a line below, so neither the label nor the date chip gets squeezed.
 */
const InviteRow = styled(Row)`
  @media (max-width: 30rem) {
    display: grid;
    grid-template-columns: auto minmax(0, 1fr);
    column-gap: 0.9rem;
    row-gap: 0;
    align-items: center;
    padding-block: 0.5rem;
  }
`;

/** Transparent on desktop, so role and Remove stay in the row. */
const InviteControls = styled.div`
  display: contents;

  @media (max-width: 30rem) {
    grid-column: 2;
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 0.5rem;

    > span {
      padding-inline: 0;
    }
  }
`;

const Who = styled.div`
  display: flex;
  flex-direction: column;
  flex: 1;
  min-width: 0;
`;

const Name = styled.span`
  font-size: 1.05rem;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
`;

const ProfileLink = styled(AtomicLink)`
  color: inherit;
  text-decoration: none;

  &:hover,
  &:focus-visible {
    text-decoration: underline;
  }
`;

const Detail = styled.span`
  color: ${p => p.theme.colors.textLight};
  font-size: 0.95rem;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
`;

/** Holds the pill without `overflow: hidden`, which clips its rounded edge. */
const BadgeLine = styled.span`
  display: flex;
  min-width: 0;
`;

const StaticRole = styled.span`
  flex-shrink: 0;
  padding-inline: 0.75rem 1.1rem;
  color: ${p => p.theme.colors.textLight};
  font-size: 0.95rem;
`;

const CountCircle = styled.span`
  display: inline-flex;
  align-items: center;
  justify-content: center;
  flex-shrink: 0;
  width: 2.6rem;
  height: 2.6rem;
  border-radius: 50%;
  border: 2px dashed ${p => p.theme.colors.bg2};
  color: ${p => p.theme.colors.textLight};
  font-size: 0.85rem;
  font-weight: bold;
`;

const InheritedText = styled.span`
  color: ${p => p.theme.colors.text1};

  strong {
    color: ${p => p.theme.colors.text};
  }
`;

const ShowButton = styled.button`
  flex-shrink: 0;
  border: none;
  background: none;
  padding: 0.4rem 0;
  color: ${p => p.theme.colors.main};
  font: inherit;
  font-weight: 600;
  cursor: pointer;

  &:hover {
    text-decoration: underline;
  }
`;

const InvitedBadge = styled.span`
  display: inline-block;
  flex-shrink: 0;
  padding: 0.05rem 0.6rem;
  line-height: 1.3;
  white-space: nowrap;
  border-radius: 999px;
  background: ${p => p.theme.colors.bg1};
  color: ${p => p.theme.colors.textLight};
  font-size: 0.8rem;
  font-weight: 600;
`;
