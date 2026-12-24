import { useMemo, useRef, useState, type JSX, type KeyboardEvent } from 'react';
import { FaMagnifyingGlass } from 'react-icons/fa6';
import { styled } from 'styled-components';
import {
  core,
  sameAgent,
  taskSchema,
  unknownSubject,
  useArray,
  useCurrentAgent,
  useResource,
  useResources,
  useServerSearch,
  useStore,
} from '@tomic/react';
import {
  InputStyled,
  InputWrapper,
} from '@tomic/ui/components/forms/InputStyles';
import { AgentAvatar } from '@tomic/resource-ui/components/Presence/AgentAvatar';
import { useAgentOptions } from '@tomic/resource-ui/hooks/useAgentOptions';
import { isAgentAddress } from '../../helpers/agentId';
import {
  includesAgent,
  isIssuedAgent,
} from '@tomic/resource-ui/helpers/agentChoices';
import {
  recentAssignees,
  recentPeople,
  suggestPeople,
} from '../../helpers/tasks/recentPeople';

export function AssigneePicker({
  subject,
  drive,
  replace,
  onPick,
}: {
  subject?: string;
  drive?: string;
  replace?: string;
  onPick: (person: string) => void;
}): JSX.Element {
  const [query, setQuery] = useState('');
  const picker = useRef<HTMLDivElement>(null);
  const term = query.trim();
  const store = useStore();
  const [agent] = useCurrentAgent();
  const me = agent?.subject;
  const task = useResource(subject);
  const [assigned] = useArray(task, taskSchema.properties.assignees);
  const history = useMemo(() => {
    if (!drive || !me) return [];

    return replace
      ? recentPeople(store, me, drive)
      : recentAssignees(me, drive);
  }, [store, me, drive, replace]);

  // Keep the search input mounted while we discover the task's drive. The
  // dialog can focus it immediately, even before suggestions are available.
  const { results, loading } = useServerSearch(
    drive && term ? term : undefined,
    {
      parents: drive,
      filters: { [core.properties.isA]: core.classes.agent },
      resetOnChange: true,
    },
  );
  const members = useAgentOptions(
    drive ?? unknownSubject,
    core.classes.agent,
    term,
    results,
  );
  const profiles = useResources(members);
  const ready =
    drive &&
    me &&
    (!replace || sameAgent(replace, me)) &&
    (!subject || task.isReady());
  const people = ready
    ? members.filter(s => {
        const profile = profiles.get(s);

        return (
          profile?.isReady() &&
          profile.hasClasses(core.classes.agent) &&
          (term || !isIssuedAgent(profile))
        );
      })
    : [];
  const excluded = replace ? [replace, ...assigned] : assigned;
  const { recent, others } = term
    ? { recent: [], others: people.filter(s => !includesAgent(excluded, s)) }
    : suggestPeople(people, history, excluded);

  const navigate = (
    event: KeyboardEvent<HTMLInputElement | HTMLButtonElement>,
  ) => {
    if (event.nativeEvent.isComposing || !picker.current) return;

    if (
      event.key === 'Enter' &&
      event.currentTarget.tagName === 'INPUT' &&
      term &&
      others.length > 0
    ) {
      event.preventDefault();
      onPick(others[0]);
    }

    if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp') return;

    const controls = Array.from(
      picker.current.querySelectorAll<HTMLElement>('input,button'),
    );
    const index = controls.indexOf(event.currentTarget);
    const next = controls[index + (event.key === 'ArrowDown' ? 1 : -1)];

    if (next) {
      event.preventDefault();
      next.focus();
    }
  };

  const person = (id: string) => {
    const name = profiles.get(id)!.title;

    return (
      <Person
        key={id}
        type='button'
        aria-label={name}
        data-testid={replace ? 'reassign-person' : 'assign-person'}
        onClick={() => onPick(id)}
        onKeyDown={navigate}
      >
        <AgentAvatar agentSubject={id} size='1.75rem' />
        <Name>{name}</Name>
      </Person>
    );
  };

  return (
    <div ref={picker}>
      <SearchField>
        <FaMagnifyingGlass aria-hidden />
        <InputStyled
          data-dialog-autofocus
          type='search'
          autoComplete='off'
          aria-label='Search people'
          placeholder='Search people'
          value={query}
          onChange={event => setQuery(event.target.value)}
          onPaste={event => {
            // Preserve direct assignment by pasted Atomic ID or legacy agent URL.
            const id = event.clipboardData.getData('text').trim();

            if (ready && isAgentAddress(id) && !includesAgent(excluded, id)) {
              event.preventDefault();
              onPick(id);
            }
          }}
          onKeyDown={navigate}
        />
      </SearchField>
      <Results data-testid='searchbox-results'>
        {recent.length > 0 && (
          <Group>
            <h2>{replace ? 'Recent people' : 'Recent assignees'}</h2>
            {recent.map(person)}
          </Group>
        )}
        {others.length > 0 && (
          <Group>
            {!term && <h2>In this drive</h2>}
            {others.map(person)}
          </Group>
        )}
        {term && ready && !loading && others.length === 0 && <p>No matches</p>}
      </Results>
    </div>
  );
}

const SearchField = styled(InputWrapper)`
  padding-inline-start: 0.6rem;
  input {
    min-width: 0;
  }
`;

const Results = styled.div`
  /* On a short screen the list scrolls, not the search field above it. */
  max-height: min(
    18rem,
    45vh,
    max(5rem, var(--dialog-max-height, 100vh) - 13rem)
  );
  overflow-y: auto;
`;

const Group = styled.section`
  margin-top: 0.6rem;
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
