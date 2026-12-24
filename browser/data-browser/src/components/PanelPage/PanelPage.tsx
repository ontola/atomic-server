import type { ComponentProps, ReactNode } from 'react';
import { LuPlus, LuSearch, LuX } from 'react-icons/lu';
import { styled } from 'styled-components';
import { Button, ButtonClean } from '@tomic/ui/components/Button';
import { ContainerNarrow } from '@tomic/ui/components/Containers';
import { LoaderBlock } from '@tomic/ui/components/Loader';
import {
  InputStyled,
  InputWrapper,
} from '@tomic/ui/components/forms/InputStyles';
import ResourceRow from '../../views/ResourceRow';
import { Panel, panelTitle } from '../SideBar/usePanelList';
import { panelIcons } from '../SideBar/panelIcons';
import type { PanelSearch } from './usePanelSearch';

function searchLabel(panel: Panel) {
  switch (panel) {
    case Panel.Tasks:
      return 'Search tasks';
    case Panel.Notifications:
      return 'Search notifications';
    case Panel.AIChats:
      return 'Search AI chats';
    case Panel.Messages:
      return 'Search messages';
    case Panel.Favorites:
      return 'Search favorites';
    case Panel.SharedWithMe:
      return 'Search shared items';
    case Panel.Ontologies:
      return 'Search ontologies';
    case Panel.Apps:
      return 'Search apps';
  }
}

interface PanelPageProps {
  panel: Panel;
  search?: PanelSearch;
  onSearchSubmit?: () => void;
  placeholder?: string;
  action?: ReactNode;
  create?: ReactNode;
  children: ReactNode;
}

/** Full-page panel content. The route or enclosing resource owns <main>. */
export function PanelPage({
  panel,
  search,
  onSearchSubmit,
  placeholder,
  action,
  create,
  children,
}: PanelPageProps) {
  const Icon = panelIcons[panel];
  const label = searchLabel(panel);

  return (
    <Page>
      <Heading>
        <h1>
          <Icon aria-hidden />
          {panelTitle(panel)}
        </h1>
        {action}
      </Heading>
      {search && (
        <Tools>
          <SearchField
            search={search}
            onSubmit={onSearchSubmit}
            label={label}
            placeholder={placeholder}
          />
          {create}
        </Tools>
      )}
      {children}
    </Page>
  );
}

function SearchField({
  search: { input, value, change, clear },
  onSubmit,
  label,
  placeholder,
}: {
  search: PanelSearch;
  onSubmit?: () => void;
  label: string;
  placeholder?: string;
}) {
  return (
    <Field>
      <LuSearch aria-hidden />
      <InputStyled
        type='search'
        enterKeyHint={onSubmit ? 'done' : undefined}
        ref={input}
        aria-label={label}
        placeholder={placeholder ?? label}
        autoComplete='off'
        value={value}
        onChange={event => change(event.target.value)}
        onKeyDown={event => {
          if (event.nativeEvent.isComposing) return;

          if (
            event.key === 'Enter' &&
            onSubmit &&
            !event.altKey &&
            !event.ctrlKey &&
            !event.metaKey &&
            !event.shiftKey
          ) {
            event.preventDefault();
            event.stopPropagation();
            if (!event.repeat) onSubmit();
          } else if (event.key === 'Escape' && value) {
            event.preventDefault();
            event.stopPropagation();
            clear();
          }
        }}
      />
      {value && (
        <Reset type='button' aria-label='Reset search' onClick={clear}>
          <LuX aria-hidden />
        </Reset>
      )}
    </Field>
  );
}

export function PanelCreate({
  children,
  ...props
}: ComponentProps<typeof Button>) {
  return (
    <Create {...props}>
      <LuPlus aria-hidden />
      {children}
    </Create>
  );
}

export function PanelEmpty({
  search,
  title,
  children,
  noMatches,
}: {
  search?: Pick<PanelSearch, 'term' | 'clear'>;
  title: string;
  children?: ReactNode;
  noMatches?: string;
}) {
  return (
    <Empty role='status'>
      <h2>{search?.term ? (noMatches ?? 'No matches') : title}</h2>
      {search?.term ? (
        <Button subtle onClick={search.clear}>
          Clear search
        </Button>
      ) : (
        children
      )}
    </Empty>
  );
}

/** All panels share list semantics and loading behavior. The renderer returns
 * a keyed li so rows like IssueRow can keep their own interactive controls. */
export function PanelList<T>({
  items,
  children,
  empty,
  loading,
  ...props
}: Omit<ComponentProps<'ul'>, 'children'> & {
  items: T[];
  children: (item: T) => ReactNode;
  empty?: ReactNode;
  loading?: boolean;
  'data-testid'?: string;
}) {
  if (!items.length && !loading && empty) return <>{empty}</>;

  return (
    <List {...props} aria-busy={loading}>
      {loading && !items.length ? (
        <li>
          <PanelLoading />
        </li>
      ) : (
        items.map(children)
      )}
    </List>
  );
}

/** Domain-specific links (e.g. encrypted conversations) can supply their own content. */
export function PanelResourceRow({
  subject,
  children,
  ...props
}: ComponentProps<'li'> & { subject: string }) {
  return (
    <ResourceItem {...props}>
      {children ?? <ResourceRow subject={subject} clickable tabbable />}
    </ResourceItem>
  );
}

export function PanelLoading() {
  return (
    <div aria-busy='true'>
      <Skeleton />
      <Skeleton />
    </div>
  );
}

const Page = styled(ContainerNarrow)`
  width: min(100%, 48rem);
  display: flex;
  flex-direction: column;
  gap: 1.25rem;
  padding-top: 1.5rem;
  min-width: 0;

  /* Not a container query: this is the container, and the Flutter app's web
     page has none around it. */
  @media (max-width: 30rem) {
    gap: 0.75rem;
    padding-top: 1rem;
  }
`;

const Heading = styled.header`
  display: flex;
  align-items: center;
  justify-content: space-between;
  flex-wrap: wrap;
  gap: 0.75rem;
  h1 {
    display: flex;
    align-items: center;
    gap: 0.6rem;
    margin: 0;
    font-size: 1.5rem;
    line-height: 1.35;
    overflow-wrap: anywhere;
    svg {
      flex-shrink: 0;
      color: ${p => p.theme.colors.main};
    }
  }
`;

const Tools = styled.div`
  display: flex;
  align-items: stretch;
  gap: 0.75rem;
  flex-wrap: wrap;
  @container (max-width: 24rem) {
    gap: 0.5rem;
  }
`;

const Field = styled(InputWrapper)`
  flex: 1 1 10rem;
  min-width: 0;
  min-height: 2.5rem;
  padding-inline-start: 0.8rem;
  input {
    min-width: 0;
    font-size: 1rem;
    &::-webkit-search-cancel-button {
      display: none;
    }
  }
  > svg {
    flex-shrink: 0;
  }
`;

const Reset = styled(ButtonClean)`
  display: grid;
  place-items: center;
  width: 2.5rem;
  align-self: stretch;
  &:hover svg,
  &:focus-visible svg {
    color: ${p => p.theme.colors.text};
  }
`;

const Create = styled(Button)`
  min-height: 2.5rem;
  max-width: 100%;
  gap: 0.4rem;
  svg {
    flex-shrink: 0;
  }
  &[aria-expanded='true'] svg {
    transform: rotate(45deg);
  }
  @container (max-width: 24rem) {
    flex-grow: 1;
    padding-inline: 0.6rem;
  }
`;

const Empty = styled.div`
  display: flex;
  flex-direction: column;
  align-items: center;
  text-align: center;
  padding: clamp(2rem, 10cqw, 4rem) 1rem;
  gap: 0.75rem;
  h2,
  p {
    margin: 0;
  }
  h2 {
    font-size: 1.125rem;
  }
  p {
    max-width: 24rem;
    text-wrap: balance;
    line-height: 1.5;
    color: ${p => p.theme.colors.textLight};
  }
`;

const List = styled.ul`
  margin: 0;
  padding: 0;
  list-style: none;
  min-width: 0;
  > li {
    list-style: none;
    margin: 0;
  }
  > li:first-child {
    border-top: none;
  }
`;

const Skeleton = styled(LoaderBlock)`
  height: 2.75rem;
  margin-bottom: 2px;
`;

const ResourceItem = styled.li`
  display: flex;
  align-items: center;
  min-height: 2.75rem;
  padding-inline: 0.5rem;
  border-radius: ${p => p.theme.radius};
  &:hover,
  &:focus-within {
    background: ${p => p.theme.colors.bg1};
  }
  > div,
  > a > div {
    min-height: 2.75rem;
  }
`;
