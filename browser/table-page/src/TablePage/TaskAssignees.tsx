import { type HTMLAttributes, type JSX } from 'react';
import { styled } from 'styled-components';
import {
  core,
  type Resource,
  taskSchema,
  useArray,
  useCurrentAgent,
  useResource,
  useString,
  useValue,
} from '@tomic/react';
import { InviteLabel } from '@tomic/resource-ui/components/InviteLabel';
import { parseTaskInvites } from '@tomic/resource-ui/helpers/taskInvites';
import { AtomicLink } from '@tomic/resource-ui/components/AtomicLink';
import { AgentAvatar } from '@tomic/resource-ui/components/Presence/AgentAvatar';
import { resourceTheme } from '@tomic/resource-ui/theme';

/** Linked profiles shared by task rows and cards, then who is invited by email
 * and gets the task once they accept. */
export function TaskAssignees({
  resource,
  label,
  assigneeProps,
}: {
  resource: Resource;
  label: string;
  /** A draggable card can isolate presses on each link from its drag sensors. */
  assigneeProps?: HTMLAttributes<HTMLDivElement>;
}): JSX.Element | null {
  const [agents] = useArray(resource, taskSchema.properties.assignees);

  const [invited] = useValue(resource, taskSchema.properties.invited);
  const invites = parseTaskInvites(invited);

  if (!agents.length && !invites.length) return null;

  return (
    <Assignees role='group' aria-label={label} title={label}>
      {agents.map(subject => (
        <Assignee key={subject} {...assigneeProps}>
          <AssigneeLink subject={subject} label={label} />
        </Assignee>
      ))}
      {invites.map(invite => (
        <Invite key={invite.id} data-testid='task-invite'>
          <InviteLabel invite={invite} />
        </Invite>
      ))}
    </Assignees>
  );
}

export function useAssigneeName(subject: string): string {
  const agent = useResource(subject);
  const [me] = useCurrentAgent();
  // useTitle falls back to the subject, which can be a long agent ID.
  const [profileName] = useString(agent, core.properties.name);
  const [shortname] = useString(agent, core.properties.shortname);

  return (
    profileName?.trim() ||
    shortname?.trim() ||
    (me?.subject === subject
      ? /* @wc-include */ 'You'
      : /* @wc-include */ 'Someone')
  );
}

function AssigneeLink({ subject, label }: { subject: string; label: string }) {
  const name = useAssigneeName(subject);

  return (
    <AtomicLink
      subject={subject}
      title={`${label} · ${name}`}
      aria-label={name}
      draggable={false}
    >
      <AgentAvatar agentSubject={subject} displayName={name} size='1.45rem' />
      <span>{name}</span>
    </AtomicLink>
  );
}

const Assignees = styled.div`
  display: flex;
  flex-wrap: wrap;
  gap: 0.25rem 0.65rem;
  min-width: 0;
  font-size: min(1em, 0.85rem);
`;

const Assignee = styled.div`
  min-width: 0;
  max-width: 100%;

  & > a {
    display: flex;
    align-items: center;
    gap: 0.3rem;
    color: ${p => resourceTheme(p.theme).colors.textLight};
  }

  & > a > span {
    overflow: hidden;
    white-space: nowrap;
    text-overflow: ellipsis;
  }
`;

const Invite = styled.div`
  min-width: 0;
  max-width: 100%;
  padding-inline: 0.45em;
  border: 1px dashed ${p => resourceTheme(p.theme).colors.bg2};
  border-radius: 1em;
  color: ${p => resourceTheme(p.theme).colors.textLight};
`;
