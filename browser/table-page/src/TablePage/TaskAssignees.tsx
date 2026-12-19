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
} from '@tomic/react';
import { AtomicLink } from '@tomic/resource-ui/components/AtomicLink';
import { AgentAvatar } from '@tomic/resource-ui/components/Presence/AgentAvatar';
import { resourceTheme } from '@tomic/resource-ui/theme';

/** Linked profiles shared by task rows and cards. */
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

  if (!agents.length) return null;

  return (
    <Assignees role='group' aria-label={label} title={label}>
      {agents.map(subject => (
        <Assignee key={subject} {...assigneeProps}>
          <AssigneeLink subject={subject} label={label} />
        </Assignee>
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
