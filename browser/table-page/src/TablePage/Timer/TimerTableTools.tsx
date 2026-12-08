import { resourceTheme } from '@tomic/resource-ui/theme';
import { TableHeadingWrapper, TableRow } from '@tomic/table';
import { useContext, type CSSProperties } from 'react';
import { styled } from 'styled-components';
import type { DerivedColumnSpec } from '../derivedColumns.js';
import { TableHeading } from '../TableHeading.js';
import { TablePageContext } from '../tablePageContext.js';
import { TableSummaryBar } from '../TableSummaryBar.js';
import { TableTotalsFooter } from '../TableTotalsFooter.js';
import type { TableColumn } from '../useTableColumns.js';

interface TimerTableToolsProps {
  columns: TableColumn[];
  derivedColumns: DerivedColumnSpec[];
}

/** Column and summary controls for a Timer whose data rows live in an iframe. */
export function TimerTableTools({
  columns,
  derivedColumns,
}: TimerTableToolsProps) {
  const {
    aggregates,
    aggregateOutcomes,
    classProperties,
    breakdownColumn,
    breakdownGranularity,
    canWriteTable,
  } = useContext(TablePageContext);
  const valueColumns = columns.filter(
    column => column.property || column.derived,
  );

  if (
    valueColumns.length === 0 ||
    (!canWriteTable && aggregates.length === 0)
  ) {
    return null;
  }

  return (
    <Tools open={aggregates.length > 0 || undefined}>
      <summary data-testid='timer-tools-toggle'>Columns and totals</summary>
      <TotalsTable
        role='table'
        aria-label='Column totals'
        data-testid='timer-tools-totals'
        style={{ '--total-columns': valueColumns.length } as CSSProperties}
      >
        <TableRow>
          <TableHeadingWrapper role='columnheader' aria-colindex={1}>
            Rows
          </TableHeadingWrapper>
          {valueColumns.map((column, index) => (
            <TableHeadingWrapper
              key={column.key}
              role='columnheader'
              aria-colindex={index + 2}
            >
              <TableHeading column={column} />
            </TableHeadingWrapper>
          ))}
        </TableRow>
        <TableTotalsFooter columns={valueColumns} standalone />
      </TotalsTable>
      {breakdownColumn && aggregates.length > 0 && (
        <TableSummaryBar
          aggregates={aggregates}
          outcomes={aggregateOutcomes}
          classProperties={classProperties}
          derivedColumns={derivedColumns}
          groupByColumn={breakdownColumn}
          granularity={breakdownGranularity}
        />
      )}
    </Tools>
  );
}

const Tools = styled.details`
  margin-block: 0.5rem;

  summary {
    cursor: pointer;
    width: fit-content;
    padding: 0.35rem 0.45rem;
    color: ${p => resourceTheme(p.theme).colors.text};
  }
`;

const TotalsTable = styled.div`
  --table-inner-padding: 0.5rem;
  --table-row-height: 2rem;
  --table-template-columns: 6rem repeat(var(--total-columns), minmax(9rem, 1fr));
  overflow-x: auto;
  width: 100%;
  margin-block-start: 0.25rem;
  border: 1px solid ${p => resourceTheme(p.theme).colors.bg2};
  border-radius: ${p => resourceTheme(p.theme).radius};

  > [role='row'] {
    width: 100%;
    min-width: calc(6rem + var(--total-columns) * 9rem);
  }
`;
