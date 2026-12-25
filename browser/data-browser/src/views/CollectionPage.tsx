import * as React from 'react';
import { styled } from 'styled-components';
import { useHotkeys } from 'react-hotkeys-hook';
import {
  useArray,
  useBoolean,
  useNumber,
  useResource,
  useResources,
  useString,
  useStore,
  properties,
  formatMemberCount,
} from '@tomic/react';
import {
  FaArrowLeft,
  FaArrowRight,
  FaInfo,
  FaTable,
  FaTableCellsLarge,
} from 'react-icons/fa6';

import { useViewport } from '../helpers/useMedia';
import { Button } from '@tomic/ui/components/Button';
import { ContainerFull } from '../components/Containers';
import Markdown from '@tomic/resource-ui/components/datatypes/Markdown';
import { NewInstanceButton } from '../components/NewInstanceButton';
import ResourceCard from './Card/ResourceCard';
import Table from '../components/Table';
import { useCurrentSubject } from '../helpers/useCurrentSubject';
import { ComboBox, type ComboBoxOption } from '../components/ComboBox';
import { AtomicLink } from '@tomic/resource-ui/components/AtomicLink';
import type { ResourcePageProps } from './ResourcePage';
import { SegmentedControl } from '../components/SegmentedControl';
import { useEffectOnce } from '../hooks/useEffectOnce';
import { Row } from '@tomic/ui/components/Row';
import { EditableTitle } from '@tomic/resource-ui/components/EditableTitle';
import { useLocalStorage } from '../hooks/useLocalStorage';
import { useQueryTitle } from '@tomic/resource-ui/hooks/useQueryTitle';

import type { JSX } from 'react';
import { canGoToPage } from './collectionPaging';

function Collection({ resource }: ResourcePageProps): JSX.Element {
  const queryTitle = useQueryTitle(resource);
  const [description] = useString(resource, properties.description);
  const viewportWidth = useViewport();
  // Keep the numeric preference saved by the original layout toggle.
  const [layout, setLayout] = useLocalStorage<number>(
    'CollectionDisplayStyle',
    viewportWidth < 700 ? 0 : 1,
  );
  const showCards = layout === 0;
  const [members] = useArray(resource, properties.collection.members);
  const [valueFilter] = useString(resource, properties.collection.value);
  const [propertyFilter] = useString(resource, properties.collection.property);
  const [currentPage = 0] = useNumber(
    resource,
    properties.collection.currentPage,
  );
  const [totalPages = 1] = useNumber(
    resource,
    properties.collection.totalPages,
  );
  // The server stopped counting: at least this many pages. Its `totalPages`
  // reaches one past a full page then, so "next" keeps going.
  const [pagesAreLowerBound] = useBoolean(
    resource,
    properties.collection.totalMembersIsLowerBound,
  );
  const [, setSubject] = useCurrentSubject();
  const params = new URL(resource.subject).searchParams;
  const sortBy = params.get('sort_by') ?? undefined;
  const descending = params.get('sort_desc') === 'true';

  // A filter on e.g. a name or parent does not identify a class.
  const classSubject =
    propertyFilter === properties.isA ? valueFilter : undefined;
  const classResource = useResource(classSubject);
  const [requiredProps] = useArray(classResource, properties.requires);
  const [recommendedProps] = useArray(classResource, properties.recommends);
  const columns = requiredProps.concat(recommendedProps);

  const [classDescription] = useString(classResource, properties.description);
  const [classTitle] = useString(classResource, properties.shortname);
  const [showClassDescription, setShowClassDescription] = React.useState(false);

  const store = useStore();

  useEffectOnce(() => {
    // Always refresh the collection when opening this page.
    // We don't have cool collection invalidation yet.
    store.fetchResourceFromServer(resource.subject);
  });

  function goToPage(page: number) {
    if (!canGoToPage(page, currentPage, totalPages)) return;
    const url = new URL(resource.subject);
    url.searchParams.set('current_page', String(page));
    setSubject(url.href);
  }

  function sort(by?: string, desc = false) {
    const url = new URL(resource.subject);
    if (by) url.searchParams.set('sort_by', by);
    else url.searchParams.delete('sort_by');
    if (desc) url.searchParams.set('sort_desc', 'true');
    else url.searchParams.delete('sort_desc');
    url.searchParams.delete('current_page');
    setSubject(url.href);
  }

  // The hook ignores inputs (including the layout radios) and editable text.
  useHotkeys('v', () => setLayout(showCards ? 1 : 0));
  useHotkeys('right', () => goToPage(currentPage + 1));
  useHotkeys('left', () => goToPage(currentPage - 1));

  const pagination = totalPages > 1 && (
    <Row center gap='0.5rem'>
      <Button
        subtle
        onClick={() => goToPage(currentPage - 1)}
        title='Previous page (left arrow)'
        disabled={currentPage <= 0}
      >
        <FaArrowLeft />
      </Button>
      <span>
        {currentPage + 1} / {formatMemberCount(totalPages, pagesAreLowerBound)}
      </span>
      <Button
        subtle
        onClick={() => goToPage(currentPage + 1)}
        title='Next page (right arrow)'
        disabled={currentPage >= totalPages - 1}
        data-test='next-page'
      >
        <FaArrowRight />
      </Button>
    </Row>
  );

  return (
    <ContainerFull>
      {queryTitle ? (
        <h1>{queryTitle}</h1>
      ) : (
        <EditableTitle resource={resource} />
      )}
      {description && <Markdown text={description} />}
      <ButtonsBar center wrapItems>
        {pagination}
        <SegmentedControl
          aria-label='Collection layout'
          options={[
            {
              value: 'cards',
              label: 'Card View (V)',
              icon: <FaTableCellsLarge />,
            },
            { value: 'table', label: 'Table View (V)', icon: <FaTable /> },
          ]}
          value={showCards ? 'cards' : 'table'}
          onChange={view => setLayout(view === 'cards' ? 0 : 1)}
        />
        {classSubject && (
          <>
            <NewInstanceButton
              subtle
              icon
              klass={classSubject}
              parent={resource.getSubjectNoParams()}
            />
            <Button
              subtle
              onClick={() => setShowClassDescription(!showClassDescription)}
              aria-expanded={showClassDescription}
              title={
                showClassDescription
                  ? `Hide ${classTitle} info`
                  : `Show ${classTitle} info`
              }
            >
              <FaInfo />
            </Button>
            <DropDownMini>
              <SortByPicker
                properties={columns}
                selected={sortBy}
                onSelect={sort}
              />
            </DropDownMini>
          </>
        )}
      </ButtonsBar>
      {showClassDescription && classSubject && (
        <>
          <AtomicLink subject={classSubject}>
            <h3>{classTitle}</h3>
          </AtomicLink>
          <Markdown text={classDescription || ''} />
        </>
      )}
      {members.length === 0 ? (
        <p>This collection is empty</p>
      ) : showCards ? (
        <CardList members={members} />
      ) : (
        <Table
          members={members}
          columns={columns}
          sortBy={sortBy}
          descending={descending}
          onSort={column => sort(column, column === sortBy && !descending)}
        />
      )}
      {pagination}
    </ContainerFull>
  );
}

type SortByPickerProps = {
  /** Subjects of the properties the collection can be sorted by. */
  properties: string[];
  selected: string | undefined;
  onSelect: (by: string | undefined) => void;
};

function SortByPicker({
  properties: subjects,
  selected,
  onSelect,
}: SortByPickerProps): JSX.Element {
  const resources = useResources(subjects);
  const sortLabel = 'Sort by';

  const options = React.useMemo<ComboBoxOption[]>(
    () =>
      subjects.map(subject => {
        const label = resources.get(subject)?.title ?? subject;

        return { value: subject, label, searchLabel: label };
      }),
    [subjects, resources],
  );

  return (
    <ComboBox
      options={options}
      selectedItem={selected}
      onSelect={onSelect}
      ariaLabel={sortLabel}
      placeholder={sortLabel}
    />
  );
}

function CardList({ members }: { members: string[] }): JSX.Element {
  return (
    <Masonry>
      {members.map((member, index) => (
        <GridItem key={member}>
          <ResourceCard initialInView={index < 10} subject={member} />
        </GridItem>
      ))}
    </Masonry>
  );
}

const DropDownMini = styled.div`
  display: inline-flex;
  flex: 1 1 12rem;
  max-width: 20rem;
`;

const GridItem = styled.div`
  margin: 0;
  word-break: break-word;
  overflow: hidden; /* fix for Firefox */
  break-inside: avoid-column;
  margin-bottom: ${p => p.theme.margin}rem;
`;

const ButtonsBar = styled(Row)`
  margin-block: ${p => p.theme.margin}rem;
`;

/**
 * A grid with columns and dynamic height items. Unfortunately, it does not work
 * properly with safari, where shadows appear cropped
 */
const Masonry = styled.div`
  margin-bottom: ${p => p.theme.margin}rem;
  column-count: 1;
  column-gap: ${props => props.theme.margin}rem;
  overflow: visible;
  box-sizing: border-box;

  @supports (grid-template-rows: masonry) {
    display: grid;
    grid-template-columns: repeat(1, 1fr);
    grid-template-rows: masonry;
    /* grid-gap: ${props => props.theme.margin}rem; */
    grid-column-gap: ${props => props.theme.margin}rem;
  }

  /* Masonry on small screens */
  @media only screen and (min-width: 600px) {
    grid-template-columns: repeat(2, 1fr);
    column-count: 2;
  }
  /* Masonry on medium-sized screens */
  @media only screen and (min-width: 1000px) {
    grid-template-columns: repeat(3, 1fr);
    column-count: 3;
  }
  /* Masonry on large screens */
  @media only screen and (min-width: 1400px) {
    grid-template-columns: repeat(4, 1fr);
    column-count: 4;
  }
`;

export default Collection;
