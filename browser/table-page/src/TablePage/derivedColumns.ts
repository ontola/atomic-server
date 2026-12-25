import {
  core,
  Datatype,
  getEffectiveConstraint,
  type Expression,
  type ExpressionBinding,
  type JSONValue,
  type Property,
  type Resource,
  type Store,
} from '@tomic/react';
import { calendarDateToLocalDate } from '@tomic/ui/helpers/dates/calendarDate';
import { stringToSlug } from '@tomic/resource-ui/helpers/stringToSlug';
import { evaluateFormula, localOffsetMinutes } from './formulaEngine.js';
import { formatClock } from './helpers/formatDuration.js';
import { formatTiny } from './helpers/formatNumber.js';

/**
 * A column whose value is computed from the row rather than stored on it: a
 * duration, a days-since, an amount, "birthday within two weeks". Configuration,
 * not code — the View lists them in `view-derived-columns` and every view kind
 * renders them. See `planning/table-templates-and-mini-apps.md`.
 *
 * The value is a formula (evaluated by the Rust `evalexpr` crate, in the browser
 * and in the store alike) over `vars`, which bind the identifiers it uses to
 * property subjects: `coalesce(until, now()) - start`.
 */
import {
  type DerivedColumnSpec,
  type DerivedValueKind,
  type DerivedVarBinding,
} from '@tomic/table';

export {
  DEFAULT_DERIVED_WIDTH,
  parseDerivedColumnSpecs,
  type DerivedColumnSpec,
  type DerivedValueKind,
  type DerivedVarBinding,
} from '@tomic/table';

/** Most properties one path reads, the row's own included (`MAX_PATH_LEN` in Rust). */
export const MAX_PATH_LEN = 4;

/** `3d ago` / `today` / `in 5d` — a days-since reads as a distance, not a count. */
function formatDays(days: number): string {
  if (days === 0) {
    return 'today';
  }

  return days > 0 ? `${days}d ago` : `in ${-days}d`;
}

const FORMATTERS: Record<DerivedValueKind, (value: number) => string> = {
  duration: formatClock,
  days: formatDays,
  // Amounts keep two decimals unless they're whole (`12` / `127.50`) or too
  // small for them (`0.00352`), like the totals (`formatAggregateValue`).
  number: value =>
    formatTiny(value) ??
    value.toLocaleString(undefined, {
      minimumFractionDigits: Number.isInteger(value) ? 0 : 2,
      maximumFractionDigits: 2,
    }),
  // A formula reads a DATE as midnight at the zone's *current* offset
  // (`localOffsetMinutes`), so it is shown through the same offset: through the
  // browser's own zone a January date read in summer would show a day early.
  date: instant =>
    new Date(instant + localOffsetMinutes() * 60_000).toLocaleDateString(
      undefined,
      { timeZone: 'UTC' },
    ),
  boolean: value => (value ? '✓' : ''),
};

export function formatDerivedValue(
  spec: Pick<DerivedColumnSpec, 'valueKind'>,
  value: number,
): string {
  return FORMATTERS[spec.valueKind ?? 'number'](value);
}

/**
 * How to show a formula's result, guessed from its shape so a typed formula
 * needs no setting: a comparison is true or false, a span between two instants
 * is a duration, `days(..)` counts days, `addDays(..)` is a date.
 */
export function inferValueKind(
  formula: string,
  /** Whether every column the formula reads is a date or a datetime. */
  readsInstants: boolean,
): DerivedValueKind | undefined {
  const operand = String.raw`(?:coalesce\((?:[^()]|\(\))*\)|\w+|now\(\))`;

  if (/[<>]=?|[!=]=|&&|\|\|/.test(formula)) {
    return 'boolean';
  }

  if (
    readsInstants &&
    new RegExp(`^\\s*${operand}\\s*-\\s*${operand}\\s*$`).test(formula)
  ) {
    return 'duration';
  }

  return /^\s*days\(.*\)\s*$/.test(formula)
    ? 'days'
    : /^\s*addDays\(.*\)\s*$/.test(formula)
      ? 'date'
      : undefined;
}

/**
 * The store's form of a column, so a total or a filter can be computed over it.
 * Another computed column it uses (`{ column: id }`) becomes a nested formula,
 * so the store needs no notion of a view's columns. `undefined` when the formula
 * is empty or names a column that is gone or uses this one in turn.
 */
export function toExpression(
  spec: DerivedColumnSpec,
  /** The view's computed columns, which this one may use. */
  specs: DerivedColumnSpec[] = [],
): Expression | undefined {
  const resolved = resolveChain(spec, specs);

  return 'expression' in resolved ? resolved.expression : undefined;
}

/**
 * Why a column's formula cannot be computed because of the other computed
 * columns it uses: one that is gone, or a chain that comes back to itself.
 */
export function chainProblem(
  spec: DerivedColumnSpec,
  specs: DerivedColumnSpec[],
): string | undefined {
  const resolved = resolveChain(spec, specs);

  return 'problem' in resolved ? resolved.problem : undefined;
}

function resolveChain(
  spec: DerivedColumnSpec,
  specs: DerivedColumnSpec[],
  using: string[] = [],
): { expression?: Expression; problem?: string } {
  if (spec.formula.trim() === '') {
    return {};
  }

  if (using.includes(spec.id)) {
    // Only the loop itself: a column that merely uses one is not part of it.
    const names = [...using.slice(using.indexOf(spec.id)), spec.id].map(
      id => specs.find(other => other.id === id)?.label ?? id,
    );
    const through = names
      .slice(1, -1)
      .map(n => `"${n}"`)
      .join(', ');

    // Read by the person in the dialog and by the assistant, so not translated.
    return {
      problem:
        names.length === 2
          ? /* @wc-ignore */ `"${names[0]}" uses itself.`
          : /* @wc-ignore */ `"${names[0]}" uses itself through ${through}.`,
    };
  }

  const vars: Record<string, ExpressionBinding> = {};

  for (const [name, binding] of Object.entries(spec.vars)) {
    if (typeof binding === 'string') {
      vars[name] = binding;
    } else if ('path' in binding) {
      vars[name] = binding.path.length === 1 ? binding.path[0] : binding;
    } else {
      const used = specs.find(other => other.id === binding.column);

      if (!used) {
        return {
          problem: /* @wc-ignore */ `The computed column "${name}" is gone.`,
        };
      }

      const inner = resolveChain(used, specs, [...using, spec.id]);

      if (!inner.expression) {
        return inner;
      }

      vars[name] = inner.expression;
    }
  }

  return { expression: { kind: 'formula', formula: spec.formula, vars } };
}

/** Every formula in an expression: its own and those of the columns it uses. */
function formulasOf(expression: Expression): string[] {
  return [
    expression.formula,
    ...Object.values(expression.vars).flatMap(binding =>
      typeof binding === 'object' && 'formula' in binding
        ? formulasOf(binding)
        : [],
    ),
  ];
}

/** Whether the formula reads the clock, so its value (and a query on it) moves. */
export function dependsOnNow(
  spec: Pick<DerivedColumnSpec, 'formula'> &
    Partial<Pick<DerivedColumnSpec, 'id' | 'label' | 'vars'>>,
  specs: DerivedColumnSpec[] = [],
): boolean {
  const expression =
    spec.vars && spec.id !== undefined
      ? toExpression(spec as DerivedColumnSpec, specs)
      : undefined;

  return (expression ? formulasOf(expression) : [spec.formula]).some(formula =>
    /\b(now|daysUntilAnniversary)\s*\(/.test(formula),
  );
}

/**
 * True while a cell's value ticks on its own every second: a running duration.
 * A days count changes once a day, so it does not subscribe to the ticker.
 */
export function isLive(
  spec: DerivedColumnSpec,
  specs: DerivedColumnSpec[] = [],
): boolean {
  const expression = toExpression(spec, specs);

  return (
    spec.valueKind === 'duration' &&
    (expression ? formulasOf(expression) : [spec.formula]).some(formula =>
      /\bnow\s*\(/.test(formula),
    )
  );
}

/** The key a path's value is passed to the evaluator under (`Binding::path_key`). */
export const pathKey = (path: string[]): string => path.join(' ');

/** Every path an expression reads, those of the columns it uses included. */
export function expressionPaths(expression: Expression): string[][] {
  const paths = new Map<string, string[]>();

  const visit = (e: Expression) => {
    for (const binding of Object.values(e.vars)) {
      if (typeof binding === 'string') {
        paths.set(binding, [binding]);
      } else if ('path' in binding) {
        paths.set(pathKey(binding.path), binding.path);
      } else {
        visit(binding);
      }
    }
  };

  visit(expression);

  return [...paths.values()];
}

/** The paths a column reads, through the computed columns it uses. */
export function specPaths(
  spec: DerivedColumnSpec,
  specs: DerivedColumnSpec[] = [],
): string[][] {
  const expression = toExpression(spec, specs);

  return expression ? expressionPaths(expression) : [];
}

/** Anything a value can be read off: a resource, or one still loading. */
interface Readable {
  get(property: string): unknown;
}

/**
 * Reads `path` from a row, the way the store does (`expression::follow` in
 * Rust): every property but the last must hold one subject, which `load` turns
 * into the next resource. Empty when a hop has no value or holds a list.
 * The subjects it passes are pushed onto `visited`, so a caller can subscribe
 * to them and re-read when a referenced resource changes or loads.
 */
export function readPath(
  read: (property: string) => unknown,
  path: string[],
  load: (subject: string) => Readable | undefined,
  visited?: string[],
): JSONValue | undefined {
  let get = read;

  for (const property of path.slice(0, -1)) {
    const next = get(property);

    if (typeof next !== 'string') {
      return undefined;
    }

    visited?.push(next);
    const resource = load(next);

    if (!resource) {
      return undefined;
    }

    get = p => resource.get(p);
  }

  return get(path[path.length - 1]) as JSONValue | undefined;
}

/**
 * The value for one row, from the current values of the paths it reads (keyed
 * by `pathKey`).
 */
export function computeDerived(
  spec: DerivedColumnSpec,
  values: Record<string, JSONValue | undefined>,
  now: number,
  specs: DerivedColumnSpec[] = [],
): number | undefined {
  const expression = toExpression(spec, specs);

  if (!expression) {
    return undefined;
  }

  return evaluateFormula(expression, values, now);
}

/** Pulls a spec's inputs off a row — for callers outside of render. */
export function rowValuesOf(
  row: Resource,
  spec: DerivedColumnSpec,
  specs: DerivedColumnSpec[] = [],
  load: (subject: string) => Readable | undefined = () => undefined,
): Record<string, JSONValue | undefined> {
  return Object.fromEntries(
    specPaths(spec, specs).map(path => [
      pathKey(path),
      readPath(property => row.get(property), path, load),
    ]),
  );
}

/**
 * Reads an instant: a TIMESTAMP is already a number of millis, a DATE is an ISO
 * day string — both place the row in time, so both are usable.
 */
export function readInstant(
  values: Record<string, JSONValue | undefined>,
  property: string,
): number | undefined {
  const value = values[property];

  if (typeof value === 'number') {
    return value;
  }

  if (typeof value === 'string') {
    // A civil date has no zone: read it as local midnight, like the local
    // date-and-time inputs, not as the UTC midnight `Date.parse` gives.
    const local = calendarDateToLocalDate(value);

    if (local) {
      return local.getTime();
    }

    const parsed = Date.parse(value);

    return Number.isNaN(parsed) ? undefined : parsed;
  }

  return undefined;
}

// --- Naming columns in a formula -------------------------------------------

/** A column's label as a formula identifier: lowercase a-z, 0-9 and `_`. */
export const columnSlug = (label: string): string =>
  label
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .replace(/^(\d)/, 'c$1') || 'column';

/** A stable comparison key for a binding. */
const bindingKey = (binding: DerivedVarBinding): string =>
  typeof binding === 'string' ? binding : JSON.stringify(binding);

/**
 * Identifier → what it reads, for columns given as `[label, binding]` (a
 * property subject, a path, or another computed column). Two labels that slug
 * alike get a numeric suffix (`price`, `price_2`), in the order given; the same
 * column listed twice (say by name and by shortname) keeps one entry. A label
 * that is already a dotted name (`project.rate`) is kept as it is.
 */
export function columnSlugs(
  columns: Array<[label: string, binding: DerivedVarBinding]>,
): Record<string, DerivedVarBinding> {
  const slugs: Record<string, DerivedVarBinding> = {};

  for (const [label, binding] of columns) {
    const base = label.includes('.')
      ? label.split('.').map(columnSlug).join('.')
      : columnSlug(label);
    let slug = base;

    for (
      let n = 2;
      slugs[slug] !== undefined &&
      bindingKey(slugs[slug]) !== bindingKey(binding);
      n++
    ) {
      slug = `${base}_${n}`;
    }

    slugs[slug] = binding;
  }

  return slugs;
}

/** Whether a property holds something a formula can read as a number. */
export function isFormulaProperty(property: Property): boolean {
  return [
    Datatype.INTEGER,
    Datatype.FLOAT,
    Datatype.TIMESTAMP,
    Datatype.DATE,
    Datatype.BOOLEAN,
  ].includes(property.datatype);
}

/** The names a formula in a view can use; see {@link formulaNames}. */
export interface FormulaNames {
  /** Identifier → what it reads. */
  names: Record<string, DerivedVarBinding>;
  /** The `reference.property` names one reference deep, for the hint. */
  reachable: string[];
}

/**
 * The names a formula in this view can use, in the order a slug clash is
 * settled (`_2` goes to the later one): the row's own columns, then
 * `reference.property` through each reference column whose class is known (up
 * to {@link MAX_PATH_LEN} properties deep), then the view's other computed
 * columns. Loads the classes and properties it needs; a reference to a class
 * that does not load is skipped.
 */
export async function formulaNames(
  store: Store,
  classSubject: string,
  classProperties: Property[],
  computed: Array<Pick<DerivedColumnSpec, 'id' | 'label'>> = [],
): Promise<FormulaNames> {
  const own: Array<[string, DerivedVarBinding]> = classProperties
    .filter(isFormulaProperty)
    .map(property => [property.shortname, property.subject]);
  const through: Array<[string, DerivedVarBinding]> = [];
  const reachable: string[] = [];

  const walk = async (
    klass: string,
    properties: Property[],
    prefix: { names: string[]; path: string[] },
  ): Promise<void> => {
    for (const property of properties) {
      if (
        property.datatype !== Datatype.ATOMIC_URL ||
        prefix.path.length + 2 > MAX_PATH_LEN
      ) {
        continue;
      }

      const target = getEffectiveConstraint(
        store,
        [klass],
        property.subject,
      ).class;

      if (!target) continue;

      const names = [...prefix.names, columnSlug(property.shortname)];
      const path = [...prefix.path, property.subject];
      let targetProperties: Property[];

      try {
        const targetClass = await store.getResource(target);
        const subjects = [
          ...((targetClass.get(core.properties.requires) as string[]) ?? []),
          ...((targetClass.get(core.properties.recommends) as string[]) ?? []),
        ];
        targetProperties = await Promise.all(
          subjects.map(subject => store.getProperty(subject)),
        );
      } catch {
        continue;
      }

      for (const reached of targetProperties.filter(isFormulaProperty)) {
        const name = [...names, columnSlug(reached.shortname)].join('.');
        through.push([name, { path: [...path, reached.subject] }]);

        if (path.length === 1) {
          reachable.push(name);
        }
      }

      await walk(target, targetProperties, { names, path });
    }
  };

  await store.getResource(classSubject).catch(() => undefined);
  await walk(classSubject, classProperties, { names: [], path: [] });

  return {
    names: columnSlugs([
      ...own,
      ...through,
      ...computed.map((spec): [string, DerivedVarBinding] => [
        spec.label,
        { column: spec.id },
      ]),
    ]),
    reachable,
  };
}

/** `evalexpr` names that are not columns: literals, and anything called. */
const NOT_COLUMNS = new Set(['true', 'false']);

/**
 * The column identifiers a formula reads — not function names or literals. A
 * dotted name (`project.rate`) is one identifier, as it is to evalexpr.
 */
export function formulaIdentifiers(formula: string): string[] {
  // The character before is matched as a group, not a lookbehind: Safari
  // before 16.4 rejects a lookbehind literal, and the whole bundle with it.
  const identifiers = formula
    .replace(/"[^"]*"/g, '')
    .matchAll(/(^|[^\w:.])([A-Za-z_](?:[\w.]*\w)?)(?!\s*\(|[\w.]|::)/g);

  return [...new Set([...identifiers].map(m => m[2]))].filter(
    name => !NOT_COLUMNS.has(name),
  );
}

/**
 * Binds the identifiers a formula uses to property subjects. An identifier that
 * names no column comes back in `unknown`, with the closest column to suggest.
 */
export function bindFormula(
  formula: string,
  slugs: Record<string, DerivedVarBinding>,
): {
  vars: Record<string, DerivedVarBinding>;
  unknown: Array<[string, string?]>;
} {
  const vars: Record<string, DerivedVarBinding> = {};
  const unknown: Array<[string, string?]> = [];

  for (const name of formulaIdentifiers(formula)) {
    if (slugs[name]) {
      vars[name] = slugs[name];
    } else {
      unknown.push([name, closest(name, Object.keys(slugs))]);
    }
  }

  return { vars, unknown };
}

function closest(name: string, candidates: string[]): string | undefined {
  const distance = (a: string, b: string): number => {
    let row = Array.from({ length: b.length + 1 }, (_, i) => i);

    for (let i = 1; i <= a.length; i++) {
      const next = [i];

      for (let j = 1; j <= b.length; j++) {
        next[j] = Math.min(
          row[j] + 1,
          next[j - 1] + 1,
          row[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1),
        );
      }

      row = next;
    }

    return row[b.length];
  };

  const [best] = [...candidates].sort(
    (x, y) => distance(name, x) - distance(name, y),
  );

  return best && distance(name, best) <= Math.max(2, name.length / 2)
    ? best
    : undefined;
}

/** Builds a spec from a name and a formula that names columns by slug. */
export function specFromFormula(
  label: string,
  formula: string,
  slugs: Record<string, DerivedVarBinding>,
  rest: Partial<Pick<DerivedColumnSpec, 'id' | 'valueKind' | 'width'>> = {},
): DerivedColumnSpec {
  return {
    id: rest.id ?? stringToSlug(label),
    label,
    formula,
    vars: bindFormula(formula, slugs).vars,
    ...(rest.valueKind ? { valueKind: rest.valueKind } : {}),
    ...(rest.width ? { width: rest.width } : {}),
  };
}
