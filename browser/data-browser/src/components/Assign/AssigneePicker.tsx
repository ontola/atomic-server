import {
  useEffect,
  useMemo,
  useRef,
  useState,
  type JSX,
  type KeyboardEvent,
} from 'react';
import { FaEnvelope, FaMagnifyingGlass, FaUserPlus } from 'react-icons/fa6';
import { css, styled } from 'styled-components';
import {
  core,
  sameAgent,
  taskSchema,
  unknownSubject,
  useArray,
  useCurrentAgent,
  useResources,
  useResourceSnapshot,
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
import { lastInputWasPointer } from '../../helpers/lastInput';
import { isEmailAddress } from '../Share/EmailInviteInput';
import { Group } from './Group';
import { CannotInvite, InviteElsewhere } from './InviteElsewhere';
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

/** Up to this many people fit a phone at once, so there is nothing to search. */
const FEW = 6;
const none: string[] = [];

/**
 * Who to assign. A few people are simply listed, more get a search field, and
 * someone who is not in the drive can be typed in (`elsewhere`), which is all
 * there is when there is nobody to choose from.
 */
export function AssigneePicker({
  subject,
  drive,
  replace,
  invite,
  initialAddress = '',
  elsewhere,
  onElsewhere,
  onPick,
  onInvite,
}: {
  subject?: string;
  drive?: string;
  replace?: string;
  /** What someone who is not in the drive would get access to. */
  invite?: InviteTarget;
  /** What was typed before the invite step, when going back from it. */
  initialAddress?: string;
  /** Show the field for someone who is not in the list. */
  elsewhere: boolean;
  onElsewhere: () => void;
  onPick: (person: string) => void;
  /** An email address was chosen. Asks first: it must not send anything. */
  onInvite: (email: string, target: SharedTarget) => void;
}): JSX.Element {
  const [query, setQuery] = useState(elsewhere ? '' : initialAddress);
  const picker = useRef<HTMLDivElement>(null);
  // Opened with a click: no focus ring until a key is used.
  const [quiet, setQuiet] = useState(lastInputWasPointer);
  const focusStyle = {
    'data-quiet': quiet || undefined,
    onKeyDownCapture: () => setQuiet(false),
  };
  const term = query.trim();
  const store = useStore();
  const [agent] = useCurrentAgent();
  const me = agent?.subject;
  const { resource: task, ready: taskReady } = useResourceSnapshot(subject);
  const [assigned] = useArray(task, taskSchema.properties.assignees);
  const history = useMemo(() => {
    if (!drive || !me) return [];

    return replace
      ? recentPeople(store, me, drive)
      : recentAssignees(me, drive);
  }, [store, me, drive, replace]);

  const { results, loading: searching } = useServerSearch(
    drive && term ? term : undefined,
    {
      parents: drive,
      filters: { [core.properties.isA]: core.classes.agent },
      resetOnChange: true,
    },
  );
  const everyone = useAgentOptions(
    drive ?? unknownSubject,
    core.classes.agent,
    '',
    none,
  );
  const found = useAgentOptions(
    drive ?? unknownSubject,
    core.classes.agent,
    term,
    results,
  );
  const { loading: driveLoading } = useResourceSnapshot(drive);
  const profiles = useResources([...new Set([...everyone, ...found])]);
  const ready =
    !!drive &&
    !driveLoading &&
    !!me &&
    (!replace || sameAgent(replace, me)) &&
    (!subject || taskReady);

  const isAgent = (s: string) => {
    const profile = profiles.get(s);

    return !!profile?.isReady() && profile.hasClasses(core.classes.agent);
  };

  const excluded = replace ? [replace, ...assigned] : assigned;
  const candidates = ready
    ? everyone.filter(s => !includesAgent(excluded, s))
    : none;
  const people = candidates.filter(
    s => isAgent(s) && !isIssuedAgent(profiles.get(s)),
  );
  // Someone who cannot be loaded is not loading any more, so this ends.
  const loading = candidates.filter(s => profiles.get(s)?.loading !== false);
  // Never take the search field away from someone who is typing in it.
  const [many, setMany] = useState(false);
  const fitting = many
    ? 'search'
    : pickerView(ready, people.length, loading.length);
  if (fitting === 'search' && !many) setMany(true);
  const view = elsewhere ? 'elsewhere' : fitting;

  const { recent, others } =
    view === 'search' && term
      ? {
          recent: none,
          others: found.filter(s => isAgent(s) && !includesAgent(excluded, s)),
        }
      : suggestPeople(
          people,
          history,
          excluded,
          view === 'list' ? FEW : undefined,
        );

  // The dialog does this when it opens, but the people can come in later. The
  // first person rather than a field: on a phone that opens the keyboard.
  useEffect(() => {
    picker.current
      ?.querySelector<HTMLElement>('[data-dialog-autofocus]')
      ?.focus();
  }, [view]);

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
        data-dialog-autofocus={
          view === 'list' && id === (recent[0] ?? others[0]) ? '' : undefined
        }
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

  const invited = <InvitedPeople task={task} />;
  const someoneElse = (
    <Person type='button' onClick={onElsewhere} onKeyDown={navigate}>
      <SomeoneElseIcon aria-hidden />
      <Name>Invite someone else</Name>
    </Person>
  );

  if (view === 'loading') return <p role='status'>Loading...</p>;

  if (view === 'elsewhere' || view === 'nobody')
    return (
      <div ref={picker}>
        <InviteElsewhere
          initialAddress={initialAddress}
          invite={invite}
          assigned={excluded}
          onPick={onPick}
          onInvite={onInvite}
        />
        {view === 'nobody' && invited}
      </div>
    );

  if (view === 'list')
    return (
      <div ref={picker}>
        <Results data-testid='searchbox-results' {...focusStyle}>
          {recent.map(person)}
          {others.map(person)}
          {someoneElse}
          {invited}
        </Results>
      </div>
    );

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

            if (isAgentAddress(id) && !includesAgent(excluded, id)) {
              event.preventDefault();
              onPick(id);
            }
          }}
          onKeyDown={navigate}
        />
      </SearchField>
      <Results data-testid='searchbox-results' {...focusStyle}>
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
        {term && !searching && others.length === 0 && !email && (
          <p>No matches</p>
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
        {!email && someoneElse}
        {!term && invited}
      </Results>
    </div>
  );
}

/**
 * Which layout fits, once that is certain: people whose profile is still
 * loading may turn out to be apps, which are not listed.
 */
function pickerView(ready: boolean, people: number, loading: number) {
  if (!ready) return 'loading';
  if (people > FEW) return 'search';
  if (people > 0 && people + loading <= FEW) return 'list';

  return loading > 0 ? 'loading' : people > 0 ? 'list' : 'nobody';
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

  /* Inside the row: the list scrolls, so it cuts off what is around it. */
  &:focus-visible {
    outline: 2px solid ${p => p.theme.colors.main};
    outline-offset: -2px;
  }

  [data-quiet] &:focus-visible {
    outline: none;
  }
`;

const Name = styled.span`
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
`;

const rowIcon = css`
  flex-shrink: 0;
  width: 1.75rem;
  color: ${p => p.theme.colors.textLight};
`;

const InviteIcon = styled(FaEnvelope)`
  ${rowIcon}
`;

const SomeoneElseIcon = styled(FaUserPlus)`
  ${rowIcon}
`;
