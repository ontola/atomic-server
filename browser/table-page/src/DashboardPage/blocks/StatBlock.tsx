import { resourceTheme } from '@tomic/resource-ui/theme';
import { useProperty } from '@tomic/react';
import { styled } from 'styled-components';
import { useMemo, type JSX } from 'react';
import {
  aggregateLabel,
  formatAggregateValue,
} from '../../TablePage/tableAggregates.js';
import { useColumnLabel } from '../../TablePage/helpers/useColumnLabel.js';
import { parseBlockAggregate } from '../dashboardBlocks.js';
import { useBlockQuery } from '../useBlockQuery.js';
import { toBlockAggregation, useBlockAggregate } from '../useBlockAggregate.js';
import { BlockShell } from './BlockShell.js';
import type { BlockProps } from './BlockProps.js';

/**
 * One number over the rows a view matches — "12 open", "€ 430 this month",
 * "5:30:00 logged".
 *
 * The number comes from the store's aggregation pass over every matching row,
 * not from adding up a page here, so it is exact and it is the same code the
 * table's totals footer runs.
 */
export function StatBlock({ block, config }: BlockProps): JSX.Element {
  const spec = useMemo(
    () => parseBlockAggregate(config.aggregate),
    [config.aggregate],
  );

  const query = useBlockQuery(config.source, config.view, config.query);
  const aggregation = useMemo(
    () => toBlockAggregation(spec, query),
    [spec, query],
  );
  const outcome = useBlockAggregate(query, aggregation);

  // A Property, not a plain Resource: the formatter needs its datatype to know
  // whether a min/max is an instant to render as a date.
  const property = useProperty(spec?.property ?? '');
  const derived = spec?.derived
    ? query.derivedColumns.find(c => c.id === spec.derived)
    : undefined;

  const value = outcome?.value;

  return (
    <BlockShell block={block} label={config.label} center>
      {query.unavailable || (query.ready && spec && !aggregation) ? (
        <Unconfigured>
          Measurement unavailable. Check the source view.
        </Unconfigured>
      ) : spec ? (
        <>
          <Value>
            {formatAggregateValue(
              value,
              spec.function,
              spec.property ? property : undefined,
              derived,
            )}
          </Value>
          <Caption>
            {config.label ? (
              <StatDescription
                spec={spec}
                derived={derived?.label}
                title={config.label}
              />
            ) : null}
          </Caption>
        </>
      ) : (
        <Unconfigured>Pick something to measure</Unconfigured>
      )}
    </BlockShell>
  );
}

/** "Sum of Amount" — what the number is, under the number itself. */
function StatDescription({
  spec,
  derived,
  title,
}: {
  spec: NonNullable<ReturnType<typeof parseBlockAggregate>>;
  derived: string | undefined;
  title: string;
}): JSX.Element {
  const property = useProperty(spec.property ?? '');
  const label = useColumnLabel(spec.property ? property : undefined);
  const column = derived ?? label;

  // A column the block is named after does not have to be named twice.
  return (
    <>
      {aggregateLabel(
        spec.function,
        spec.function === 'count' || column === title ? undefined : column,
      )}
    </>
  );
}

const Value = styled.span`
  font-size: clamp(1.6rem, 4cqw, 2.4rem);
  font-weight: bold;
  line-height: 1.1;
  overflow-wrap: anywhere;
`;

const Caption = styled.span`
  color: ${p => resourceTheme(p.theme).colors.textLight};
  font-size: 0.8rem;
`;

const Unconfigured = styled.span`
  color: ${p => resourceTheme(p.theme).colors.textLight};
  font-style: italic;
`;
