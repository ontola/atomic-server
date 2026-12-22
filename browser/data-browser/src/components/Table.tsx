import { styled, css } from 'styled-components';
import {
  useProperty,
  useResource,
  Datatype,
  Resource,
  urls,
} from '@tomic/react';
import { ResourceInline } from '@tomic/resource-ui/views/ResourceInline/index';
import { FaSort, FaSortDown, FaSortUp } from 'react-icons/fa6';
import { Button } from '@tomic/ui/components/Button';
import { ValueForm } from '@tomic/resource-ui/components/forms/ValueForm/index';
import { memo, type JSX } from 'react';

type Sorting = {
  sortBy?: string;
  descending: boolean;
  onSort: (column: string) => void;
};

type TableProps = Sorting & {
  members: string[];
  /** Array of property URLs to be shown in columns */
  columns: string[];
};

function Table({ members, columns, ...sorting }: TableProps) {
  // The shortname already appears in the resource column.
  const propsArray = columns.filter(item => item !== urls.properties.shortname);

  return (
    <TableScroll>
      <TableStyled>
        <thead>
          <tr>
            <CellHeaderStyled style={{ minWidth: '10rem' }}>
              Resource
            </CellHeaderStyled>
            {propsArray.map(prop => (
              <HeaderItem key={prop} subject={prop} {...sorting} />
            ))}
          </tr>
        </thead>
        <tbody>
          {members.map(member => (
            <TableRow propsArray={propsArray} key={member} subject={member} />
          ))}
        </tbody>
      </TableStyled>
    </TableScroll>
  );
}

const TableScroll = styled.div`
  overflow-x: auto;
  margin-inline: ${p => -p.theme.margin}rem;
  margin-bottom: ${p => p.theme.margin}rem;
`;

const TableStyled = styled.table`
  border-collapse: collapse;
  width: 100%;
`;

function HeaderItem({
  subject,
  sortBy,
  descending,
  onSort,
}: Sorting & { subject: string }) {
  const property = useProperty(subject);
  const active = sortBy === subject;
  const SortIcon = !active ? FaSort : descending ? FaSortDown : FaSortUp;
  const direction = descending ? 'descending' : 'ascending';

  let minWidth = '6rem';

  switch (property.datatype) {
    case Datatype.STRING:
    case Datatype.RESOURCEARRAY:
      minWidth = '15rem';
      break;
    case Datatype.MARKDOWN:
      minWidth = '25rem';
      break;
    case Datatype.BOOLEAN:
    case Datatype.INTEGER:
      minWidth = '6rem';
      break;
    default:
      break;
  }

  return (
    <CellHeaderStyled
      style={{ minWidth }}
      aria-sort={active ? direction : undefined}
    >
      <ResourceInline subject={subject} />{' '}
      {!property.isDynamic && (
        <Button
          title={`Sort by ${property.shortname}`}
          onClick={() => onSort(subject)}
          icon
          data-test={`sort-${subject}`}
        >
          <SortIcon />
        </Button>
      )}
    </CellHeaderStyled>
  );
}

type RowProps = {
  subject: string;
  propsArray: string[];
};

const TableRow = memo(function TableRow({ subject, propsArray }: RowProps) {
  const resource = useResource(subject, {
    // We don't need to fetch all members for Collections when looking at a Table view.
    allowIncomplete: true,
  });

  if (resource === null) {
    return null;
  }

  return (
    <RowStyled about={subject}>
      <CellStyled>
        <ResourceInline subject={subject} />
      </CellStyled>
      {propsArray.map(prop => {
        return <Cell key={prop} resource={resource} prop={prop} />;
      })}
    </RowStyled>
  );
});

const RowStyled = styled.tr`
  background-color: ${p => p.theme.colors.bg};
  border-top: solid 1px ${props => props.theme.colors.bg2};

  &:last-child {
    border-bottom: solid 1px ${props => props.theme.colors.bg2};
  }
`;

const CellContainer = styled.div`
  overflow: auto;
  /* Not a pretty solution, but it's better than having really large cells. */
  max-height: 5rem;
  max-width: 40rem;
`;

type CellProps = {
  prop: string;
  resource: Resource;
};

function Cell({ resource, prop: propUrl }: CellProps): JSX.Element {
  return (
    <CellStyled>
      <CellContainer>
        <ValueForm key={propUrl} resource={resource} propertyURL={propUrl} />
      </CellContainer>
    </CellStyled>
  );
}

const cellStyles = css`
  padding: ${p => p.theme.margin / 2}rem;
  padding-left: ${p => p.theme.margin}rem;
  vertical-align: top;

  &:last-child {
    width: 100% !important;
    max-width: 100% !important;
  }
`;

const CellHeaderStyled = styled.th`
  text-align: left;
  ${cellStyles}
  font-weight: bold;
  white-space: nowrap;
`;

const CellStyled = styled.td`
  ${cellStyles}
`;

export default Table;
