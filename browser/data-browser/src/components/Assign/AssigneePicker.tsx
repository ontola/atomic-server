import { useMemo, useRef, useState, type JSX, type KeyboardEvent } from 'react';
import { FaEnvelope, FaMagnifyingGlass } from 'react-icons/fa6';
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
import { taskInvitesOf } from '@tomic/resource-ui/helpers/taskInvites';
import { isEmailAddress } from '../Share/EmailInviteInput';
import { InvitedPeople } from './InvitedPeople';
import type { InviteTarget, SharedTarget } from './useInviteTarget';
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
  invite,
  initialQuery = '',
  onPick,
  onInvite,
}: {
  subject?: string;
  drive?: string;
  replace?: string;
  /** What someone who is not in the drive would get access to. */
  invite?: InviteTarget;
  /** What was typed before the invite step, when going back from it. */
  initialQuery?: string;
  onPick: (person: string) => void;
  /** An email address was chosen. Asks first: it must not send anything. */
  onInvite: (email: string, target: SharedTarget) => void;
}): JSX.Element {
  const [query, setQuery] = useState(initialQuery);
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

  const email = isEmailAddress(term) ? term : undefined;
  const shared = email && invite?.kind !== 'blocked' ? invite : undefined;

  const navigate = (
    event: KeyboardEvent<HTMLInputElement | HTMLButtonElement>,
  ) => {
    if (event.nativeEvent.isComposing || !picker.current) return;

    if (
      event.key === 'Enter' &&
      event.currentTarget.tagName === 'INPUT' &&
      term
    ) {
      // Search is fuzzy, and a pick assigns at once. So a whole address only
      // picks the person who goes by it; anyone else it finds takes a click.
      const [first] = email
        ? others.filter(id =>
            profiles.get(id)?.title.toLowerCase().includes(email.toLowerCase()),
          )
        : others;

      if (first || shared) event.preventDefault();
      if (first) onPick(first);
      else if (email && shared) onInvite(email, shared);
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
          aria-label='Search people or type an email address'
          placeholder='Search people or type an email address'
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
        {email && shared && (
          <Person
            type='button'
            data-testid='assign-invite-row'
            onClick={() => onInvite(email, shared)}
            onKeyDown={navigate}
          >
            <InviteIcon aria-hidden />
            <Name>Invite {email}</Name>
          </Person>
        )}
        {email && invite?.kind === 'blocked' && (
          <CannotInvite reason={invite.reason} />
        )}
        {term && ready && !loading && others.length === 0 && !email && (
          <p>No matches</p>
        )}
        {!term && taskInvitesOf(task).length > 0 && (
          <Group>
            <h2>Invited</h2>
            <InvitedPeople task={task} />
          </Group>
        )}
      </Results>
    </div>
  );
}

function CannotInvite({
  reason,
}: {
  reason: Extract<InviteTarget, { kind: 'blocked' }>['reason'];
}) {
  switch (reason) {
    case 'part':
      return (
        <p>
          You cannot invite someone by email to one comment or checklist item.
          Share the page with them first, then assign it to them here.
        </p>
      );
    case 'read-only':
      return (
        <p>
          You cannot invite someone here, because you may not edit this. Ask
          someone who can to share the page with them first, then assign it.
        </p>
      );
    case 'personal':
      return (
        <p>
          You cannot invite someone to your personal drive. It would share your
          AI chats, notifications and favourites too. Move this to another drive
          first, then assign it.
        </p>
      );
  }
}

const SearchField = styled(InputWrapper)`
  padding-inline-start: 0.6rem;
  input {
    min-width: 0;
  }
`;

const Results = styled.div`
  max-height: min(18rem, 45vh);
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

const InviteIcon = styled(FaEnvelope)`
  flex-shrink: 0;
  width: 1.75rem;
  color: ${p => p.theme.colors.textLight};
`;
