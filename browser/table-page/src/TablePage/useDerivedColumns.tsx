import { resourceTheme } from '@tomic/resource-ui/theme';
import {
  ResourceEvents,
  useResource,
  useStore,
  type JSONValue,
} from '@tomic/react';
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useState,
  useSyncExternalStore,
  type JSX,
} from 'react';
import { styled } from 'styled-components';
import type { TableColumn } from './useTableColumns.js';
import {
  DEFAULT_DERIVED_WIDTH,
  computeDerived,
  formatDerivedValue,
  isLive,
  pathKey,
  readPath,
  specPaths,
  type DerivedColumnSpec,
} from './derivedColumns.js';
import { useFormulaReady } from './formulaEngine.js';

/**
 * One shared 1s ticker for every live cell on screen, rather than an interval
 * each. It only runs while something is subscribed, so a table whose derived
 * columns are all settled ticks zero times.
 */
const subscribers = new Set<(now: number) => void>();
let intervalId: number | undefined;

function subscribeToTick(fn: (now: number) => void): () => void {
  subscribers.add(fn);

  if (intervalId === undefined) {
    intervalId = window.setInterval(() => {
      const now = Date.now();

      for (const sub of subscribers) {
        sub(now);
      }
    }, 1000);
  }

  return () => {
    subscribers.delete(fn);

    if (subscribers.size === 0 && intervalId !== undefined) {
      window.clearInterval(intervalId);
      intervalId = undefined;
    }
  };
}

/** `Date.now()`, refreshed every second while `active`. */
export function useNow(active: boolean): number {
  const [now, setNow] = useState(() => Date.now());

  // Before paint: `now` is from the last time this was active, and a timer
  // started since then would show a negative duration for a moment.
  useLayoutEffect(() => {
    if (!active) {
      return;
    }

    setNow(Date.now());

    return subscribeToTick(setNow);
  }, [active]);

  return now;
}

/**
 * Turns a View's derived-column specs into grid columns, using the `virtual`
 * seam — so the editor stack (`FancyTable<T>`, `useCellSizes<T>`) never learns
 * that computed columns exist, and every table feature keeps working around
 * them.
 */
export function useDerivedColumns(specs: DerivedColumnSpec[]): TableColumn[] {
  // The specs are parsed out of the View's JSON, so their identity churns on
  // every render. Keying on their serialized shape keeps both the columns and
  // the `Cell` component bound to each spec stable — otherwise every derived
  // cell would remount once a render.
  const specsKey = JSON.stringify(specs);

  return useMemo(() => {
    const stable = JSON.parse(specsKey) as DerivedColumnSpec[];

    return stable.map((spec): TableColumn => {
      const Cell = ({ subject }: { subject: string }): JSX.Element => (
        <DerivedCell subject={subject} spec={spec} specs={stable} />
      );

      return {
        key: `derived:${spec.id}`,
        derived: spec,
        virtual: {
          label: spec.label,
          width: spec.width ?? DEFAULT_DERIVED_WIDTH,
          Cell,
        },
      };
    });
  }, [specsKey]);
}

/**
 * The current values of the paths a formula reads off a row, re-read whenever
 * the row or a resource a path passes through changes — as many as the formula
 * names, in one hook call, so the number of hooks never depends on the formula
 * (the rules of hooks). A referenced resource that is not loaded yet reads as
 * empty and starts loading; its arrival re-renders the cell.
 *
 * Reading `resource.get(...)` during render instead made the React Compiler
 * memoize the result on the resource proxy's identity, which never changes
 * because the store mutates resources in place: a computed column showed what it
 * computed at mount until the page was reloaded. The snapshot is therefore read
 * inside `useSyncExternalStore`, as a string, so equal values are equal.
 */
function useRowValues(
  subject: string,
  paths: string[][],
): Record<string, JSONValue | undefined> {
  const store = useStore();
  const resource = useResource(subject);
  const stable = resource.stable;
  // The resources the paths went through on the last read, newline-joined.
  const [linked, setLinked] = useState('');
  const subscribe = useCallback(
    (notify: () => void) => {
      const unsubscribers = [
        store.subscribe(subject, () => notify()),
        stable.on(ResourceEvents.LocalChange, notify),
        ...linked
          .split('\n')
          .filter(Boolean)
          .map(linkedSubject => store.subscribe(linkedSubject, () => notify())),
      ];

      return () => unsubscribers.forEach(unsubscribe => unsubscribe());
    },
    [store, subject, stable, linked],
  );

  const read = () => {
    const visited: string[] = [];
    const values = Object.fromEntries(
      paths.map(path => [
        pathKey(path),
        readPath(
          property => resource.get(property),
          path,
          linkedSubject => store.getResourceLoading(linkedSubject),
          visited,
        ) ?? null,
      ]),
    );

    return JSON.stringify([values, [...new Set(visited)].join('\n')]);
  };

  const json = useSyncExternalStore(subscribe, read, read);
  const [values, visited] = useMemo(
    () => JSON.parse(json) as [Record<string, JSONValue | null>, string],
    [json],
  );

  useEffect(() => {
    if (visited !== linked) setLinked(visited);
  }, [visited, linked]);

  return useMemo(
    () =>
      Object.fromEntries(
        Object.entries(values).map(([key, value]) => [key, value ?? undefined]),
      ),
    [values],
  );
}

function DerivedCell({
  subject,
  spec,
  specs,
}: {
  subject: string;
  spec: DerivedColumnSpec;
  /** The view's computed columns, which this one may use. */
  specs: DerivedColumnSpec[];
}): JSX.Element {
  const values = useRowValues(subject, specPaths(spec, specs));
  // The evaluator loads lazily: until it has, a cell is empty rather than wrong.
  const ready = useFormulaReady();

  // A running duration ticks; a finished one reads the same at any instant.
  const live =
    ready &&
    isLive(spec, specs) &&
    computeDerived(spec, values, 0, specs) !==
      computeDerived(spec, values, 1, specs);
  const now = useNow(live);
  const value = ready ? computeDerived(spec, values, now, specs) : undefined;

  return (
    <Value $live={live} data-testid={`derived-${spec.id}`}>
      {value === undefined ? '' : formatDerivedValue(spec, value)}
    </Value>
  );
}

// A div, not a span: the grid row draws its cell borders with `& > div`, so a
// span would render without any.
const Value = styled.div<{ $live: boolean }>`
  display: flex;
  align-items: center;
  padding-inline: var(--table-inner-padding);
  font-variant-numeric: tabular-nums;
  font-weight: ${p => (p.$live ? 'bold' : 'normal')};
  color: ${p =>
    p.$live
      ? resourceTheme(p.theme).colors.mainSelectedFg
      : resourceTheme(p.theme).colors.text};
`;
