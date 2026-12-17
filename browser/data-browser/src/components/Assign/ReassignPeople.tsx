import { useMemo, type JSX } from 'react';
import { styled } from 'styled-components';
import {
  core,
  sameAgent,
  taskSchema,
  useArray,
  useCurrentAgent,
  useResource,
  useResources,
  useStore,
} from '@tomic/react';
import { AgentAvatar } from '@tomic/resource-ui/components/Presence/AgentAvatar';
import {
  agentChoices,
  isIssuedAgent,
} from '@tomic/resource-ui/helpers/agentChoices';
import { recentPeople, suggestPeople } from '../../helpers/tasks/recentPeople';

export function ReassignPeople({
  subject,
  drive,
  me,
  onPick,
}: {
  subject: string;
  drive: string;
  me: string;
  onPick: (person: string) => void;
}): JSX.Element | null {
  const store = useStore();
  const [agent] = useCurrentAgent();
  const task = useResource(subject);
  const [assigned] = useArray(task, taskSchema.properties.assignees);
  const root = useResource(drive);
  const [writers] = useArray(root, core.properties.write);
  const [readers] = useArray(root, core.properties.read);
  const history = useMemo(
    () => recentPeople(store, me, drive),
    [store, me, drive],
  );
  const members = useMemo(
    () => agentChoices(undefined, writers, readers),
    [writers, readers],
  );
  const profiles = useResources(members);

  if (
    !agent?.subject ||
    !sameAgent(me, agent.subject) ||
    !root.isReady() ||
    !task.isReady()
  )
    return null;

  const people = members.filter(s => {
    const profile = profiles.get(s);

    return (
      profile?.isReady() &&
      profile.hasClasses(core.classes.agent) &&
      !isIssuedAgent(profile)
    );
  });
  const { recent, others } = suggestPeople(people, history, [me, ...assigned]);

  const person = (id: string) => {
    const name = profiles.get(id)!.title;

    return (
      <Person
        key={id}
        type='button'
        aria-label={name}
        data-testid='reassign-person'
        onClick={() => onPick(id)}
      >
        <AgentAvatar agentSubject={id} size='1.75rem' />
        <Name>{name}</Name>
      </Person>
    );
  };

  return (
    <>
      {recent.length > 0 && (
        <Group>
          <h2>Recent people</h2>
          {recent.map(person)}
        </Group>
      )}
      {others.length > 0 && (
        <Group>
          <h2>In this drive</h2>
          {others.map(person)}
        </Group>
      )}
    </>
  );
}

const Group = styled.section`
  margin-top: 1rem;
  h2 {
    margin: 0 0 0.3rem;
    font: inherit;
    font-weight: 600;
    font-size: 0.85rem;
    color: ${p => p.theme.colors.textLight};
  }
`;

const Person = styled.button`
  display: flex;
  align-items: center;
  gap: 0.65rem;
  width: 100%;
  padding: 0.45rem;
  border: none;
  border-radius: ${p => p.theme.radius};
  background: transparent;
  color: inherit;
  font: inherit;
  cursor: pointer;

  &:hover,
  &:focus-visible {
    background: ${p => p.theme.colors.bg1};
  }
`;

const Name = styled.span`
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
`;
