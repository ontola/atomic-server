import { resourceTheme } from '@tomic/resource-ui/theme';
import { useMemo, type JSX } from 'react';
import { styled } from 'styled-components';
import {
  core,
  isAtomicIdentifier,
  useProperty,
  useResource,
  useString,
} from '@tomic/react';
import {
  OptionOverridesContext,
  useOptionOverrides,
} from '@tomic/resource-ui/components/Tag/optionOverrides';
import {
  formatAggregateValue,
  formatGroupKey,
} from '../../TablePage/tableAggregates.js';
import {
  parseBlockAggregate,
  parseBlockChartSpec,
} from '../dashboardBlocks.js';
import { useBlockQuery } from '../useBlockQuery.js';
import { toBlockAggregation, useBlockAggregate } from '../useBlockAggregate.js';
import { BlockShell } from './BlockShell.js';
import type { BlockProps } from './BlockProps.js';
import { ResourceInline } from '@tomic/resource-ui/views/ResourceInline/index';

/**
 * A number per bucket, drawn as horizontal bars.
 *
 * Horizontal on purpose: bucket labels are category names, dates and tag names,
 * and those read left-to-right at any width. A vertical bar chart would need
 * rotated labels to survive a narrow block.
 *
 * The drawing is ours — a grid and a filled div per bar, which is all a bar
 * chart is. The *spec* is Vega-Lite-shaped so an assistant can write one from
 * training it already has, and so a real Vega renderer stays a drop-in later:
 * the grammar is the contract, not the library.
 */
export function ChartBlock({ block, config }: BlockProps): JSX.Element {
  const spec = useMemo(
    () => parseBlockAggregate(config.aggregate),
    [config.aggregate],
  );
  const chart = useMemo(
    () => parseBlockChartSpec(config.chartSpec),
    [config.chartSpec],
  );

  const query = useBlockQuery(config.source, config.view, config.query);

  const aggregation = useMemo(
    () =>
      chart?.field
        ? toBlockAggregation(spec, query, {
            property: chart.field,
            granularity: chart.granularity ?? 'exact',
          })
        : undefined,
    [spec, query, chart],
  );

  const outcome = useBlockAggregate(query, aggregation);
  // Groups are named the way the table itself shows its options.
  const [classSubject] = useString(
    useResource(config.source),
    core.properties.classtype,
  );
  const optionOverrides = useOptionOverrides(useResource(classSubject));
  // A Property, not a plain Resource: the formatter needs its datatype to know
  // whether a min/max is an instant to render as a date.
  const property = useProperty(spec?.property ?? '');
  const derived = spec?.derived
    ? query.derivedColumns.find(c => c.id === spec.derived)
    : undefined;

  const groups = outcome?.groups ?? [];
  // Bars are scaled against the largest value, not against zero-to-max of the
  // axis: a chart of one bucket should still show a full bar.
  const max = groups.reduce((m, g) => Math.max(m, Math.abs(g.value ?? 0)), 0);

  if (!spec || !chart?.field) {
    return (
      <BlockShell block={block} label={config.label}>
        <Empty>Pick a number and something to group it by</Empty>
      </BlockShell>
    );
  }

  return (
    <BlockShell block={block} label={config.label}>
      {query.unavailable || (query.ready && !aggregation) ? (
        <Empty>Measurement unavailable. Check the source view.</Empty>
      ) : groups.length === 0 ? (
        <Empty>No data yet</Empty>
      ) : (
        <Bars>
          {groups.map(group => (
            <Bar key={group.key}>
              <Label title={group.key}>
                <OptionOverridesContext value={optionOverrides}>
                  <BucketLabel
                    bucketKey={group.key}
                    granularity={chart.granularity ?? 'exact'}
                  />
                </OptionOverridesContext>
              </Label>
              <Track>
                <Fill
                  style={{
                    width: `${max > 0 ? (Math.abs(group.value ?? 0) / max) * 100 : 0}%`,
                  }}
                />
              </Track>
              <Amount>
                {formatAggregateValue(
                  group.value,
                  spec.function,
                  spec.property ? property : undefined,
                  derived,
                )}
              </Amount>
            </Bar>
          ))}
        </Bars>
      )}
      {outcome?.groups_truncated ? (
        <Note>Showing the largest {groups.length} groups</Note>
      ) : null}
    </BlockShell>
  );
}

/**
 * A bucket key is a date, a literal value, or a Tag subject — a select property
 * groups by tag subject, so those have to resolve to the tag's name rather than
 * render as a DID.
 */
function BucketLabel({
  bucketKey,
  granularity,
}: {
  bucketKey: string;
  granularity: 'exact' | 'day' | 'month';
}): JSX.Element {
  const looksLikeSubject =
    bucketKey.startsWith('http') || isAtomicIdentifier(bucketKey);

  if (looksLikeSubject) {
    return <ResourceInline subject={bucketKey} />;
  }

  return <>{formatGroupKey(bucketKey, granularity)}</>;
}

const Bars = styled.div`
  display: flex;
  flex-direction: column;
  gap: ${p => resourceTheme(p.theme).size(1)};
  overflow-y: auto;
  min-height: 0;
`;

const Bar = styled.div`
  display: grid;
  grid-template-columns: minmax(4rem, 8rem) 1fr auto;
  align-items: center;
  gap: ${p => resourceTheme(p.theme).size(1)};
  font-size: 0.8rem;
`;

const Label = styled.span`
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
  color: ${p => resourceTheme(p.theme).colors.textLight};
`;

const Track = styled.span`
  background-color: ${p => resourceTheme(p.theme).colors.bg2};
  border-radius: ${p => resourceTheme(p.theme).radius};
  height: 0.75rem;
  min-width: 0;
`;

const Fill = styled.span`
  display: block;
  height: 100%;
  min-width: 2px;
  background-color: ${p => resourceTheme(p.theme).colors.main};
  border-radius: ${p => resourceTheme(p.theme).radius};
`;

const Amount = styled.span`
  font-variant-numeric: tabular-nums;
  white-space: nowrap;
`;

const Empty = styled.span`
  color: ${p => resourceTheme(p.theme).colors.textLight};
  font-style: italic;
`;

const Note = styled.span`
  color: ${p => resourceTheme(p.theme).colors.textLight};
  font-size: 0.75rem;
`;
