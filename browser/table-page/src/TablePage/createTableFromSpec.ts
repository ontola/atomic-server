import { resumableInstallation } from '@tomic/lib';
import {
  Client,
  Datatype,
  JSONValue,
  Resource,
  Server,
  Store,
  commits,
  core,
  dataBrowser,
  getEffectiveConstraint,
  perfSpan,
  server,
  setClassConstraint,
  tryExpandRef,
  urls,
  validateDatatype,
  type ConstraintPatch,
} from '@tomic/react';
import { ViewKind } from './tableViewKinds.js';
import { ME_VALUE, type FilterOperator } from './tableFiltering.js';
import {
  bindFormula,
  chainProblem,
  columnSlugs,
  formulaIdentifiers,
  formulaNames,
  specFromFormula,
  type DerivedColumnSpec,
  type DerivedValueKind,
  type DerivedVarBinding,
} from './derivedColumns.js';
import {
  shortnameOf,
  stringToSlug,
} from '@tomic/resource-ui/helpers/stringToSlug';
import { rowActionKey } from './rowActions.js';
import type { RowActionKind, RowActionSpec } from './rowActions.js';
import {
  attachPropertiesToClass,
  createOptionTags,
  createPropertyOnClass,
  createSelectPropertyOnClass,
  selectConstraintPatch,
  type TagSeed,
} from './Kanban/createSelectProperty.js';

/**
 * The compact, high-level column vocabulary a caller (a template, or the AI
 * assistant) uses to describe a table — one entry per column, no ontology
 * plumbing. Maps onto the same datatypes the New Column dialog offers.
 */
export type TableColumnType =
  | 'text'
  | 'markdown'
  | 'number'
  | 'decimal'
  | 'date'
  | 'datetime'
  | 'checkbox'
  | 'relation'
  | 'file'
  | 'select';

/**
 * An option of a `select` column: its name, or a stable `key` with the name to
 * show. The key becomes the Tag's shortname, so a spec (and an app reading the
 * table) can name the option whatever language its name is in.
 */
export type TableOptionSpec = string | { key: string; name: string };

export const optionName = (option: TableOptionSpec): string =>
  typeof option === 'string' ? option : option.name;

export interface TableColumnSpec {
  /**
   * A stable name for this column, e.g. `due-date`. It becomes the property's
   * shortname, and views, formulas (`due_date`), rows and apps can refer to the
   * column by it while `name` follows the language of the app. For a shared
   * property (`propertySubject`) it has to be that property's own shortname.
   */
  key?: string;
  /** Reuse an existing property without modifying its definition. */
  propertySubject?: string;
  name: string;
  type: TableColumnType;
  /** For `select` columns: the tag options, e.g. ['Todo', 'Doing', 'Done']. */
  options?: TableOptionSpec[];
  /**
   * For `select` and `relation` columns: a row may have several of the options,
   * or link to several resources. By default it has one, and picking another
   * replaces it.
   */
  multiple?: boolean;
  /** For `number` and `decimal` columns: the lowest value a cell takes. */
  min?: number;
  /** For `number` and `decimal` columns: the highest value a cell takes. */
  max?: number;
  /**
   * For `relation` columns: the class the link must point at, so the cell's
   * picker searches that class instead of everything. A class subject.
   */
  targetClass?: string;
  description?: string;
  /**
   * The value a new row starts with, from whichever view it is added: an option
   * name or key for a `select` column (e.g. 'Todo'), else the literal. Stored on the
   * table as its row defaults.
   */
  default?: string | number | boolean;
}

/**
 * A computed column: a name and a formula that refers to this table's columns by
 * the lowercase slug of their name (`Last watered` is `last_watered`) and
 * resolves to property subjects on creation.
 */
export interface TableDerivedColumnSpec {
  /** A stable name to refer to it by; its id. Defaults to a slug of `name`. */
  key?: string;
  /** The column heading, e.g. 'Duration'. */
  name: string;
  /** e.g. `coalesce(end, now()) - start`. See the table-formulas skill. */
  formula: string;
  /** How the number is shown; a plain number when omitted. */
  valueKind?: DerivedValueKind;
}

/**
 * A statistic shown under a view's rows. Computed by the store over every row
 * the view matches, so it costs a number rather than a fetch of every row.
 */
export interface TableAggregateSpec {
  /** One of sum / count / avg / min / max. */
  function: 'sum' | 'count' | 'avg' | 'min' | 'max';
  /** The column to aggregate, by name. Omit for `count` to count rows. */
  column?: string;
  /**
   * A computed column of this view to aggregate instead of a stored one, by its
   * name — a duration, an amount. The store evaluates it per row, so the total
   * still covers every matching row.
   */
  computedColumn?: string;
  /** Which totals row it shows in, from 0. One statistic per column per row. */
  row?: number;
}

export interface TableViewSpec {
  /** A stable name for this view, to find it in the result. */
  key?: string;
  name: string;
  kind: ViewKind;
  /**
   * The column this view arranges rows by: for `kanban` the `select` column
   * whose tags become the board columns, for `calendar` the date column that
   * places rows on days, for `timer` the datetime column holding each entry's
   * start, for `issues` the `select` status column whose Done/Closed option
   * marks an issue closed.
   */
  groupByColumn?: string;
  /** For `timer` views: the datetime column holding each entry's end. */
  endColumn?: string;
  /** Columns computed from each row rather than stored on it. */
  derivedColumns?: TableDerivedColumnSpec[];
  /** Statistics shown under the rows (sum, count, average, min, max). */
  aggregates?: TableAggregateSpec[];
  /** Buttons this view puts on each row. */
  rowActions?: TableRowActionSpec[];
  /** A button above the rows that creates one. */
  quickAdd?: TableQuickAddSpec;
  /** A column to break those statistics down by — one subtotal per value. */
  breakdownColumn?: string;
  /** For a date or timestamp breakdown column: the bucket size. */
  breakdownGranularity?: 'day' | 'month' | 'exact';
  /** The column this view sorts by. */
  sortByColumn?: string;
  /** Sort descending (newest / largest first). */
  sortDesc?: boolean;
  /** Constraints on which rows the view shows, combined with AND. */
  filters?: TableFilterSpec[];
  /** The columns this view shows, in order. Omitted columns are hidden. */
  columns?: string[];
  /**
   * The full display order, which can also place columns that aren't
   * properties: a computed column by its name, or `timer` for the timer's
   * Start/Stop button.
   */
  columnOrder?: string[];
  default?: boolean;
}

/**
 * One button on every row, in the caller's column-name vocabulary. `kind` is a
 * closed vocabulary of patches — see `rowActions.ts`.
 */
export interface TableRowActionSpec {
  /**
   * A stable id for this action, used as its column key. Defaults to a slug of
   * the label — worth setting explicitly when the label is symbols ("+1" and
   * "-1" both slug to "1"), and it is how a later `configure_view` addresses
   * this action rather than guessing.
   */
  id?: string;
  /** What the button says. */
  label: string;
  kind: RowActionKind;
  /** The column it writes, by name. */
  column: string;
  /**
   * What to write: the option name for `setValue` on a select column (or the
   * literal for a text/number one), the step for `increment`. Not used by
   * `setNow` or `toggle`.
   */
  value?: string | number;
}

/**
 * The view's create button, in the caller's column-name vocabulary. Its presets
 * reuse the row-action verbs, applied to the row being created.
 */
export interface TableQuickAddSpec {
  /** What the button says, e.g. 'Log a feed'. */
  label: string;
  /**
   * A column to type into before creating, by name — usually 'name'. Omit for a
   * button that just creates.
   */
  field?: string;
  placeholder?: string;
  /** Values the new row starts with. */
  presets?: {
    kind: RowActionKind;
    column: string;
    value?: string | number;
  }[];
}

/** One row constraint, in the caller's column-name vocabulary. */
export interface TableFilterSpec {
  column: string;
  /** Defaults to `eq`. */
  operator?: FilterOperator;
  /** For a `select` column, the option name works. */
  value: string;
}

export interface TableSpec {
  name: string;
  /** What a single row is called ("Issue", "Employee"); names the row class.
   *  Falls back to "Row". */
  rowName?: string;
  columns: TableColumnSpec[];
  views?: TableViewSpec[];
  /**
   * Initial rows to insert, each an object of column name → cell value, plus
   * `name` for the row title. `select` cells accept the tag option name (or
   * its subject); a single value is wrapped into the required array.
   */
  rows?: Array<Record<string, JSONValue>>;
}

export interface BuildTableResult {
  tableSubject: string;
  classSubject: string;
  /** Column name → created property subject. */
  columns: Record<string, string>;
  /** For `select` columns: column name → (tag option name → tag subject). */
  tags: Record<string, Record<string, string>>;
  /** Subjects of the rows created from `spec.rows`, in the same order. */
  rowSubjects: string[];
  /** View key (its name when it has none) → view subject. */
  views: Record<string, string>;
}

const DATATYPE_BY_TYPE: Record<Exclude<TableColumnType, 'select'>, Datatype> = {
  text: Datatype.STRING,
  markdown: Datatype.MARKDOWN,
  number: Datatype.INTEGER,
  decimal: Datatype.FLOAT,
  date: Datatype.DATE,
  datetime: Datatype.TIMESTAMP,
  checkbox: Datatype.BOOLEAN,
  relation: Datatype.ATOMIC_URL,
  file: Datatype.ATOMIC_URL,
};

/** A relation to several resources holds a list of them, as a select does. */
const datatypeOf = ({ type, multiple }: TableColumnSpec): Datatype =>
  type === 'select' || (type === 'relation' && multiple)
    ? Datatype.RESOURCEARRAY
    : DATATYPE_BY_TYPE[type];

/** Throws for a column that is asked to hold several values and cannot. */
export function refuseMultiple(columns: TableColumnSpec[]): void {
  for (const { name, type, multiple } of columns)
    if (multiple && type !== 'select' && type !== 'relation')
      throw new Error(
        `Column "${name}" (${type}) can't hold several values. Only a select or a relation column can: use one of those, or a table of its own with a row per value.`,
      );
}

/** Every way a spec may name an option (name or key, any casing) → its Tag. */
function optionRefs(
  column: TableColumnSpec,
  tags: Record<string, string>,
): Record<string, string> {
  const refs: Record<string, string> = {};

  for (const [name, subject] of Object.entries(tags)) {
    refs[name] = refs[name.toLowerCase()] = subject;
  }

  for (const option of column.options ?? []) {
    if (typeof option !== 'string') refs[option.key] = tags[option.name];
  }

  return refs;
}

/** Prefer the drive's default ontology as the parent, else the drive itself. */
export async function resolveOntologyParent(
  store: Store,
  driveSubject: string,
): Promise<string> {
  const drive = await store.getResource<Server.Drive>(driveSubject);
  const ontologyParent = drive.props.defaultOntology;

  return ontologyParent &&
    !ontologyParent.startsWith('internal:') &&
    !ontologyParent.includes('unknown-subject')
    ? ontologyParent
    : driveSubject;
}

/** Naming fields shared by a new row class and a corrected draft. */
export function rowClassNaming(tableName: string, rowName?: string) {
  const name = rowName?.trim() || 'Row';

  return {
    [core.properties.shortname]: shortnameOf(name),
    [core.properties.name]: name,
    [core.properties.description]: `Represents a row in the ${tableName} table`,
  };
}

/**
 * Creates (but does not save) a table's row class — named after what a single
 * row IS ("Issue", "Employee"), not a generic "row", which reads wrong on
 * every instance. The single class-genesis used by every table-creation flow
 * (templates, the New Table dialog, the AI's create_table tool).
 */
export async function createRowClass(
  store: Store,
  opts: { parent: string; tableName: string; rowName?: string },
): Promise<Resource> {
  return store.newResource({
    parent: opts.parent,
    isA: core.classes.class,
    propVals: {
      ...rowClassNaming(opts.tableName, opts.rowName),
      [core.properties.recommends]: [core.properties.name],
    },
  });
}

/** How many options a `select` cell takes; undefined for any number. */
const selectMax = (column: TableColumnSpec): number | undefined =>
  column.multiple ? undefined : 1;

/** The range of a number column, as a class constraint. */
const rangeConstraint = ({ min, max }: TableColumnSpec): ConstraintPatch => ({
  ...(min === undefined ? {} : { minimum: min }),
  ...(max === undefined ? {} : { maximum: max }),
});

const optionSeed = (option: TableOptionSpec): TagSeed =>
  typeof option === 'string'
    ? { name: option }
    : { name: option.name, shortname: option.key };

export async function createColumnOnClass(
  store: Store,
  tableClass: Resource,
  column: TableColumnSpec,
  /**
   * Leave the property off the ontology and the row class; the caller attaches
   * every column of the table in one go. See `attachPropertiesToClass`.
   */
  deferAttach = false,
): Promise<{
  subject: string;
  tags?: Record<string, string>;
  /** Set when each cell holds a list of subjects (a relation to several). */
  list?: boolean;
}> {
  // The assistant names the target class by the short ref a tool result gave
  // it (`#3f9a…`), which is not a subject.
  if (column.targetClass) {
    column = {
      ...column,
      targetClass: tryExpandRef(column.targetClass) ?? column.targetClass,
    };
  }

  if (column.propertySubject) {
    const property = await store.getResource(column.propertySubject);
    const datatype = property.get(core.properties.datatype);
    // A shared relation property decides whether it holds one link or many
    // (`task/v1/assignees` holds several Agents).
    const expected =
      column.type === 'select'
        ? [Datatype.RESOURCEARRAY]
        : column.type === 'relation'
          ? [Datatype.ATOMIC_URL, Datatype.RESOURCEARRAY]
          : [DATATYPE_BY_TYPE[column.type]];

    if (
      !property.hasClasses(core.classes.property) ||
      !expected.includes(datatype as Datatype)
    ) {
      throw new Error(
        `Shared property ${column.name} has an incompatible datatype`,
      );
    }

    const tags: Record<string, string> = {};

    if (column.type === 'select') {
      if (!property.hasClasses(dataBrowser.classes.selectProperty))
        throw new Error(
          `Shared property ${column.name} is not a select property`,
        );
      // A shared property may still carry legacy `allowsOnly` options. Take
      // them over into this table's own class map, which is where options
      // live now; otherwise this table gets fresh options from the spec.
      const legacy = (
        getEffectiveConstraint(store, [], property.subject).enum ?? []
      ).filter((v): v is string => typeof v === 'string');

      const byShortname: Record<string, string> = {};

      for (const subject of legacy) {
        const tag = await store.getResource(subject);
        tags[String(tag.get(core.properties.name))] = subject;
        byShortname[String(tag.get(core.properties.shortname))] = subject;
      }

      if (legacy.length > 0) {
        for (const option of column.options ?? []) {
          const subject =
            typeof option === 'string' ? tags[option] : byShortname[option.key];
          if (!subject)
            throw new Error(
              `Shared property ${column.name} has no option ${optionName(option)}`,
            );
          tags[optionName(option)] = subject;
        }

        await setClassConstraint(
          tableClass,
          property.subject,
          selectConstraintPatch(legacy, selectMax(column)),
        );
      } else {
        const created = await createOptionTags(
          store,
          property.subject,
          (column.options ?? []).map(optionSeed),
          tableClass.subject,
        );
        Object.assign(tags, created.byName);
        await setClassConstraint(
          tableClass,
          property.subject,
          selectConstraintPatch(created.subjects, selectMax(column)),
        );
      }
    } else if (column.type === 'relation' && column.targetClass) {
      await setClassConstraint(tableClass, property.subject, {
        class: column.targetClass,
      });
    } else if (column.min !== undefined || column.max !== undefined) {
      await setClassConstraint(
        tableClass,
        property.subject,
        rangeConstraint(column),
      );
    }

    if (!deferAttach)
      await attachPropertiesToClass(store, tableClass, [property.subject]);

    return {
      subject: property.subject,
      ...(column.type === 'select' ? { tags } : {}),
      ...(column.type === 'relation' && datatype === Datatype.RESOURCEARRAY
        ? { list: true }
        : {}),
    };
  }

  if (column.type === 'select') {
    return createSelectPropertyOnClass(store, tableClass, {
      name: column.name,
      shortname: column.key,
      tags: (column.options ?? []).map(optionSeed),
      max: selectMax(column),
      deferAttach,
    });
  }

  const datatype = datatypeOf(column);
  const subject = await createPropertyOnClass(store, tableClass, {
    deferAttach,
    name: column.name,
    shortname: column.key,
    datatype,
    constraint: rangeConstraint(column),
    // A money or measurement column renders with two decimals rather than as a
    // bare float. The same shape the number property form writes, so its own
    // form (currency, percentage, more decimals) opens on it afterwards.
    classes:
      column.type === 'decimal' ? [dataBrowser.classes.formattedNumber] : [],
    propVals:
      column.type === 'decimal'
        ? {
            [dataBrowser.properties.numberFormatting]:
              urls.instances.numberFormats.number,
            [dataBrowser.properties.decimalPlaces]: 2,
          }
        : {},
    classtype:
      column.type === 'file'
        ? server.classes.file
        : // A relation that names its target class gets a picker scoped to that
          // class instead of a search across everything.
          column.type === 'relation'
          ? column.targetClass
          : undefined,
    description: column.description,
  });

  return {
    subject,
    ...(datatype === Datatype.RESOURCEARRAY ? { list: true } : {}),
  };
}

/**
 * The columns' `default`s as the table's `table-row-defaults`: property subject
 * to value, with a select option's name resolved to its tag.
 */
export function specRowDefaults(
  specColumns: TableColumnSpec[],
  columns: Record<string, string>,
  tags: Record<string, Record<string, string>>,
): Record<string, JSONValue> {
  const defaults: Record<string, JSONValue> = {};

  for (const column of specColumns) {
    const property = columns[column.name];

    if (column.default === undefined || !property) {
      continue;
    }

    if (column.type === 'select') {
      const tag = tags[column.name]?.[String(column.default)];

      if (!tag) {
        throw new Error(
          `Column "${column.name}" has no option "${column.default}" to default to`,
        );
      }

      defaults[property] = [tag];
    } else {
      defaults[property] = column.multiple ? [column.default] : column.default;
    }
  }

  return defaults;
}

/**
 * The title column is not in a spec, so whoever wrote it in another language
 * calls it "Naam" or "Titel" and has to hear what it is called here.
 */
const unknownColumn = (
  reference: string,
  role: string,
  columns: Record<string, string>,
) =>
  new Error(
    /* @wc-ignore */ `Unknown column "${reference}" for ${role}. The title column is always called "name", in every language. The other columns: ${
      Object.keys(columns)
        .filter(name => name.toLowerCase() !== 'name')
        .join(', ') || '(none)'
    }`,
  );

/**
 * Finds what is wrong with a spec before anything of it is made, by
 * translating its views and rows with stand-ins for the subjects.
 */
function checkSpec(spec: TableSpec): void {
  refuseMultiple(spec.columns);
  const columns: Record<string, string> = {};
  const tags: Record<string, Record<string, string>> = {};

  spec.columns.forEach((column, index) => {
    const options = Object.fromEntries(
      (column.options ?? []).map((option, n) => [
        optionName(option),
        `atomic:option-${index}-${n}`,
      ]),
    );

    for (const reference of [column.key, column.name]) {
      if (reference === undefined) continue;
      columns[reference] = `atomic:column-${index}`;
      if (column.type === 'select')
        tags[reference] = optionRefs(column, options);
    }
  });

  // A shared property has options and a datatype of its own.
  const own = spec.columns.filter(column => !column.propertySubject);
  specRowDefaults(own, columns, tags);

  for (const view of spec.views ?? []) {
    // What a column of a linked table is called is only known from the store.
    const paths = (view.derivedColumns ?? [])
      .flatMap(derived => formulaIdentifiers(derived.formula))
      .filter(name => name.includes('.'));
    buildViewPropVals(view, columns, tags, {
      pathNames: Object.fromEntries(
        paths.map(name => [name, 'atomic:linked-column']),
      ),
    });
  }

  for (const row of spec.rows ?? []) {
    rowToPropVals(row, columns, tags, { lists: new Set() });

    for (const column of own) {
      const cell = row[column.name] ?? (column.key && row[column.key]);
      if (cell === undefined || cell === null || cell === ME_VALUE) continue;

      checkCell(column, cell, tags[column.name]);
    }
  }
}

function checkCell(
  column: TableColumnSpec,
  cell: JSONValue,
  tags: Record<string, string> = {},
): void {
  if (column.type === 'select') {
    for (const option of [cell].flat())
      if (!tags[String(option)] && !Client.isValidSubject(option))
        throw new Error(
          `Column "${column.name}" has no option "${option}". Its options: ${(column.options ?? []).map(optionName).join(', ')}`,
        );

    return;
  }

  try {
    // A list may be given as its only value.
    const value = column.multiple ? [cell].flat() : cell;
    validateDatatype(value, datatypeOf(column));
  } catch (e) {
    throw new Error(
      `Column "${column.name}" (${column.type}) can't hold ${JSON.stringify(cell)}: ${(e as Error).message}`,
    );
  }
}

/**
 * Translates one row spec (column name or key → cell value) into propVals keyed
 * by property subject. `name` (any casing) maps to the core name property,
 * select cells map option names to their Tags and are wrapped into the
 * ResourceArray the datatype requires, and `ME_VALUE` is whoever is signed in.
 */
function rowToPropVals(
  row: Record<string, JSONValue>,
  columns: Record<string, string>,
  tags: Record<string, Record<string, string>>,
  opts: { lists: ReadonlySet<string>; me?: string },
): Record<string, JSONValue> {
  const propVals: Record<string, JSONValue> = {};

  for (const [column, cell] of Object.entries(row)) {
    const value = cell === ME_VALUE ? opts.me : cell;

    if (value === undefined || value === null) {
      continue;
    }

    if (column.toLowerCase() === 'name') {
      propVals[core.properties.name] = value;
      continue;
    }

    const property = columns[column];

    if (!property) {
      throw unknownColumn(column, 'a row', columns);
    }

    const tagsByName = tags[column];

    if (tagsByName) {
      const options = Array.isArray(value) ? value : [value];
      propVals[property] = options.map(
        option => tagsByName[String(option)] ?? String(option),
      );
    } else if (opts.lists.has(property) && !Array.isArray(value)) {
      propVals[property] = [value];
    } else {
      propVals[property] = value;
    }
  }

  propVals[commits.properties.createdAt] = Date.now();

  return propVals;
}

/**
 * Turns the caller's column-name arguments into property subjects. A value that
 * is already a subject passes through, so config copied off an existing view
 * still works; anything else must name a column, or the caller silently gets a
 * column that computes nothing.
 */
/**
 * Turns row actions in the caller's vocabulary into the stored shape: column
 * names become property subjects, and a select column's option name becomes its
 * tag subject. An action naming a column that doesn't exist is an error rather
 * than a silently dead button.
 */
function resolveRowActions(
  actions: TableRowActionSpec[],
  require: (reference: string, context: string) => string,
  tagsByColumn: Record<string, Record<string, string>>,
): RowActionSpec[] {
  const taken = new Set<string>();

  return actions.map(action => {
    const property = require(action.column, `row action "${action.label}"`);

    const base = stringToSlug(action.id ?? action.label) || action.kind;
    let id = base;
    let n = 2;

    while (taken.has(id)) {
      id = `${base}-${n++}`;
    }

    taken.add(id);

    // A select column's options are resources; the caller names them ("Done"),
    // the same way a filter value does.
    const options =
      tagsByColumn[action.column] ??
      tagsByColumn[action.column.toLowerCase()] ??
      {};
    const value =
      typeof action.value === 'string'
        ? (options[action.value.toLowerCase()] ?? action.value)
        : action.value;

    return {
      id,
      label: action.label,
      kind: action.kind,
      property,
      ...(value === undefined ? {} : { value }),
    };
  });
}

const derivedId = (spec: TableDerivedColumnSpec): string =>
  shortnameOf(spec.key ?? spec.name);

function resolveDerivedColumns(
  specs: TableDerivedColumnSpec[],
  columnSubjectByName: Record<string, string>,
  /** `reference.property` names, from {@link pathFormulaNames}. */
  pathNames: Record<string, DerivedVarBinding> = {},
): DerivedColumnSpec[] {
  // Stored columns first, so a computed column that slugs alike gets the `_2`.
  const slugs = columnSlugs([
    ...Object.entries(columnSubjectByName),
    ...Object.entries(pathNames),
    ...specs.flatMap(
      (spec): Array<[string, DerivedVarBinding]> =>
        [spec.key, spec.name]
          .filter(name => name !== undefined)
          .map(name => [name, { column: derivedId(spec) }]),
    ),
  ]);

  const resolved = specs.map(spec => {
    const { unknown } = bindFormula(spec.formula, slugs);

    if (unknown.length > 0) {
      throw new Error(
        `Unknown column "${unknown[0][0]}" in the formula of computed column "${spec.name}". Name columns by their lowercase slug, a column of a linked row as link.column, and another computed column by its slug: ${Object.keys(slugs).join(', ')}`,
      );
    }

    return specFromFormula(spec.name, spec.formula, slugs, {
      id: derivedId(spec),
      valueKind: spec.valueKind,
    });
  });

  for (const spec of resolved) {
    const problem = chainProblem(spec, resolved);

    if (problem) {
      throw new Error(`Computed column "${spec.label}": ${problem}`);
    }
  }

  return resolved;
}

/**
 * The `reference.property` names the computed columns of `views` may use: the
 * columns of the rows the table's reference columns point at. Looked up only
 * when a formula uses a dotted name, since it loads those classes.
 */
export async function pathFormulaNames(
  store: Store,
  classSubject: string,
  propertySubjects: string[],
  views: Array<Pick<TableViewSpec, 'derivedColumns'>>,
): Promise<Record<string, DerivedVarBinding>> {
  const usesPaths = views.some(view =>
    view.derivedColumns?.some(derived =>
      formulaIdentifiers(derived.formula).some(name => name.includes('.')),
    ),
  );

  if (!usesPaths) {
    return {};
  }

  const properties = await Promise.all(
    [...new Set(propertySubjects)].map(subject => store.getProperty(subject)),
  );
  const { names } = await formulaNames(store, classSubject, properties);

  return Object.fromEntries(
    Object.entries(names).filter(([name]) => name.includes('.')),
  );
}

/** Resolves an aggregate's column name to a property subject, or a computed
 *  column's name to its id. */
function resolveAggregates(
  specs: TableAggregateSpec[],
  resolve: (reference: string, role: string) => string,
  /** The computed columns of this view, by name and key. */
  derivedIds: ReadonlyMap<string, string>,
): Array<{
  id: string;
  property?: string;
  derived?: string;
  function: string;
  row?: number;
}> {
  const taken = new Set<string>();

  return specs.map(spec => {
    let property: string | undefined;
    let derived: string | undefined;

    if (spec.computedColumn) {
      derived = derivedIds.get(spec.computedColumn.toLowerCase());

      if (!derived) {
        throw new Error(
          `Unknown computed column "${spec.computedColumn}" for the ${spec.function} total. This view's computed columns: ${
            [...derivedIds.keys()].join(', ') || '(none)'
          }`,
        );
      }
    } else if (spec.column) {
      property = resolve(spec.column, `the ${spec.function} total`);
    }

    const base = stringToSlug(
      `${spec.function}-${spec.computedColumn ?? spec.column ?? 'rows'}-${spec.row ?? 0}`,
    );
    let id = base;

    for (let n = 2; taken.has(id); n++) {
      id = `${base}-${n}`;
    }

    taken.add(id);

    return {
      id,
      property,
      ...(derived ? { derived } : {}),
      function: spec.function,
      ...(spec.row ? { row: spec.row } : {}),
    };
  });
}

/**
 * Translates a view spec into the propVals a View resource stores. Shared by
 * table creation and `configure_view`, so a view built by the assistant and one
 * it edits afterwards can never drift apart.
 *
 * With `partial`, only the fields the caller named are returned — editing a
 * view's sort must not silently drop its filters.
 */
export function buildViewPropVals(
  view: TableViewSpec,
  columnSubjectByName: Record<string, string>,
  tagsByColumn: Record<string, Record<string, string>> = {},
  opts: {
    partial?: boolean;
    /**
     * Computed columns the view already has. A total can name one
     * without the same call re-declaring the column — which is how the assistant
     * works: add the column, then total it.
     */
    existingDerivedColumns?: Array<{ id: string; label: string }>;
    /** `reference.property` names a formula may use; see {@link pathFormulaNames}. */
    pathNames?: Record<string, DerivedVarBinding>;
  } = {},
): Record<string, JSONValue> {
  const propVals: Record<string, JSONValue> = {};
  const partial = !!opts.partial;
  const derivedIds = new Map<string, string>();

  for (const { id, label } of opts.existingDerivedColumns ?? []) {
    derivedIds.set(label.toLowerCase(), id);
    derivedIds.set(id, id);
  }

  for (const spec of view.derivedColumns ?? []) {
    derivedIds.set(spec.name.toLowerCase(), derivedId(spec));
    derivedIds.set(derivedId(spec), derivedId(spec));
  }

  /** Resolves a column name (or subject) the caller used. */
  const column = (reference: string | undefined): string | undefined => {
    if (!reference) {
      return undefined;
    }

    if (reference.toLowerCase() === 'name') {
      return core.properties.name;
    }

    return (
      columnSubjectByName[reference] ??
      columnSubjectByName[reference.toLowerCase()] ??
      (Client.isValidSubject(reference) ? reference : undefined)
    );
  };

  const require = (reference: string, role: string): string => {
    const subject = column(reference);

    if (!subject) {
      throw unknownColumn(reference, role, columnSubjectByName);
    }

    return subject;
  };

  if (!partial || view.name !== undefined) {
    propVals[core.properties.name] = view.name;
  }

  if (!partial || view.kind !== undefined) {
    propVals[dataBrowser.properties.viewKind] = view.kind;
  }

  const groupBy = column(view.groupByColumn);

  if (groupBy) {
    propVals[dataBrowser.properties.viewGroupBy] = groupBy;
  }

  const end = column(view.endColumn);

  if (end) {
    propVals[dataBrowser.properties.viewEndProp] = end;
  }

  if (view.sortByColumn !== undefined) {
    propVals[
      dataBrowser.properties.viewSortBy
    ] = require(view.sortByColumn, 'the sort');
    propVals[dataBrowser.properties.viewSortDesc] = !!view.sortDesc;
  } else if (view.sortDesc !== undefined) {
    propVals[dataBrowser.properties.viewSortDesc] = view.sortDesc;
  }

  if (view.filters !== undefined) {
    propVals[dataBrowser.properties.viewFilters] = view.filters.map(filter => {
      const subject = require(filter.column, 'a filter');
      // A select column filters by tag subject, but the caller says "Done".
      const tags =
        tagsByColumn[filter.column] ??
        tagsByColumn[filter.column.toLowerCase()] ??
        {};

      return {
        property: subject,
        operator: filter.operator ?? 'eq',
        value:
          tags[filter.value] ??
          tags[filter.value.toLowerCase()] ??
          filter.value,
      };
    }) as unknown as JSONValue;
  }

  if (view.columns !== undefined) {
    propVals[dataBrowser.properties.viewColumns] = view.columns.map(name =>
      require(name, 'the column list'),
    );
  }

  if (view.columnOrder !== undefined) {
    propVals[dataBrowser.properties.viewColumnOrder] = view.columnOrder.map(
      reference => {
        // The order can also place columns that are not properties.
        if (reference.toLowerCase() === 'timer') {
          return 'timer-action';
        }

        const asColumn = column(reference);

        if (asColumn) {
          return asColumn;
        }

        // A row action, by its label or id.
        const action = view.rowActions?.find(
          a => stringToSlug(a.id ?? a.label) === stringToSlug(reference),
        );

        if (action) {
          return rowActionKey(stringToSlug(action.id ?? action.label));
        }

        // A computed column, by the name or key it was created with.
        return `derived:${derivedIds.get(reference.toLowerCase()) ?? stringToSlug(reference)}`;
      },
    ) as unknown as JSONValue;
  }

  if (view.derivedColumns !== undefined) {
    // A spec is plain JSON, just a narrower shape than `JSONValue` describes.
    propVals[dataBrowser.properties.viewDerivedColumns] = resolveDerivedColumns(
      view.derivedColumns,
      columnSubjectByName,
      opts.pathNames,
    ) as unknown as JSONValue;
  }

  if (view.aggregates !== undefined) {
    propVals[dataBrowser.properties.viewAggregates] = resolveAggregates(
      view.aggregates,
      require,
      derivedIds,
    ) as unknown as JSONValue;
  }

  if (view.rowActions !== undefined) {
    propVals[dataBrowser.properties.viewRowActions] = resolveRowActions(
      view.rowActions,
      require,
      tagsByColumn,
    ) as unknown as JSONValue;
  }

  if (view.quickAdd !== undefined) {
    const { label, field, placeholder, presets } = view.quickAdd;

    propVals[dataBrowser.properties.viewQuickAdd] = {
      label,
      ...(field ? { field: require(field, 'quick-add field') } : {}),
      ...(placeholder ? { placeholder } : {}),
      presets: (presets ?? []).map(preset => {
        const property = require(preset.column, `quick-add preset for "${label}"`);
        const options =
          tagsByColumn[preset.column] ??
          tagsByColumn[preset.column.toLowerCase()] ??
          {};
        const value =
          typeof preset.value === 'string'
            ? (options[preset.value.toLowerCase()] ?? preset.value)
            : preset.value;

        return {
          kind: preset.kind,
          property,
          ...(value === undefined ? {} : { value }),
        };
      }),
      // A spec is plain JSON, just a narrower shape than `JSONValue` describes.
    } as unknown as JSONValue;
  }

  const breakdown = column(view.breakdownColumn);

  if (breakdown) {
    propVals[dataBrowser.properties.viewGroupByColumn] = breakdown;
    propVals[dataBrowser.properties.viewGroupGranularity] =
      view.breakdownGranularity ?? 'day';
  }

  return propVals;
}

/**
 * Creates one view under `table` and returns it. Linking it into the table's
 * `tableViews` is the caller's job — a table's views are all written to the
 * same two properties, so a table built from a spec links them in a single
 * commit rather than one per view.
 */
async function createViewResource(
  store: Store,
  table: Resource,
  view: TableViewSpec,
  columnSubjectByName: Record<string, string>,
  tagsByColumn: Record<string, Record<string, string>>,
  pathNames: Record<string, DerivedVarBinding>,
): Promise<Resource> {
  const viewResource = await store.newResource({
    parent: table.subject,
    isA: dataBrowser.classes.view,
    propVals: buildViewPropVals(view, columnSubjectByName, tagsByColumn, {
      pathNames,
    }),
  });
  await viewResource.save();

  return viewResource;
}

/** Takes a new row class away again, also from the ontology that lists it. */
async function removeRowClass(store: Store, rowClass: Resource): Promise<void> {
  const parent = await store.getResource(
    rowClass.get(core.properties.parent) as string,
  );
  const listed = parent.get(core.properties.classes) as string[] | undefined;

  if (listed?.includes(rowClass.subject)) {
    await parent.set(
      core.properties.classes,
      listed.filter(subject => subject !== rowClass.subject),
    );
    await parent.save();
  }

  await rowClass.destroy();
}

/**
 * Builds a complete table — row class, columns, table resource, and any saved
 * views — from one declarative spec. This is the single primitive behind both
 * the in-app table templates and the assistant's `create_table` tool: callers
 * describe *what* they want, not the ~4-resource-per-column commit dance.
 *
 * Does not navigate; returns the created subjects so the caller decides what to
 * do next (open it, link it, keep building).
 */
export async function buildTableFromSpec(
  store: Store,
  spec: TableSpec,
  opts: {
    parent: string;
    driveSubject: string;
    addToOntology: (resource: Resource) => Promise<void>;
    /** Stable app-owned setup key. Repeating the same spec resumes its resources. */
    installationKey?: string;
    /** Runs once the table can hold rows, before its views are made. The table
     * then stays, also when a view fails. */
    onTable?: (table: string, rowClass: string) => Promise<void>;
  },
): Promise<BuildTableResult> {
  if (opts.installationKey)
    store = await resumableInstallation(
      store,
      opts.driveSubject,
      opts.installationKey,
      spec,
    );
  const closeBuild = perfSpan('table.build', { name: spec.name });
  checkSpec(spec);

  const closeParent = perfSpan('table.resolveOntologyParent');
  const ontologyParent = await resolveOntologyParent(store, opts.driveSubject);
  closeParent();

  const closeClass = perfSpan('table.rowClass');
  const rowClass = await createRowClass(store, {
    parent: ontologyParent,
    tableName: spec.name,
    rowName: spec.rowName,
  });
  await opts.addToOntology(rowClass);
  closeClass();

  const columns: Record<string, string> = {};
  const tags: Record<string, Record<string, string>> = {};

  // What the rest of the spec may call a column or an option: its key or name.
  const columnRefs: Record<string, string> = {};
  const tagRefs: Record<string, Record<string, string>> = {};
  const lists = new Set<string>();

  const columnSubjects: string[] = [];

  for (const column of spec.columns) {
    const closeColumn = perfSpan('table.column', { type: column.type });
    // `true`: hold off registering each column on the ontology and the row
    // class — those are the same two resources for every column, so one
    // attach at the end costs two commits instead of two per column.
    const created = await createColumnOnClass(store, rowClass, column, true);
    closeColumn();
    columns[column.name] = created.subject;
    columnSubjects.push(created.subject);

    if (created.list) lists.add(created.subject);

    if (created.tags) {
      tags[column.name] = created.tags;
    }

    // The key first: a formula spells a column the way its shortname does.
    for (const reference of [column.key, column.name]) {
      if (reference === undefined) continue;
      columnRefs[reference] = created.subject;
      if (created.tags) tagRefs[reference] = optionRefs(column, created.tags);
    }
  }

  await attachPropertiesToClass(store, rowClass, columnSubjects);

  const closeTable = perfSpan('table.tableResource');
  const rowDefaults = specRowDefaults(spec.columns, columnRefs, tagRefs);
  const table = await store.newResource({
    parent: opts.parent,
    isA: dataBrowser.classes.table,
    propVals: {
      [core.properties.name]: spec.name,
      [core.properties.classtype]: rowClass.subject,
      ...(Object.keys(rowDefaults).length > 0
        ? { [dataBrowser.properties.tableRowDefaults]: rowDefaults }
        : {}),
    },
  });
  await table.save();
  closeTable();
  await opts.onTable?.(table.subject, rowClass.subject);

  try {
    return await fillTable();
  } catch (error) {
    // The caller hears that the table was not made and tries again, so it has
    // to be gone: otherwise that leaves two tables of the same name. One with
    // an `installationKey` is resumed instead. The columns stay in the
    // ontology: another table may use them by now, and the next try will.
    // One that went to `onTable` stays: there may be a row in it by now.
    if (!opts.installationKey && !opts.onTable) {
      await table.destroy().catch(() => undefined);
      await removeRowClass(store, rowClass).catch(() => undefined);
    }

    throw error;
  }

  async function fillTable(): Promise<BuildTableResult> {
    const viewSubjects: string[] = [];
    const views: Record<string, string> = {};
    let defaultViewSubject: string | undefined;

    const pathNames = await pathFormulaNames(
      store,
      rowClass.subject,
      Object.values(columns),
      spec.views ?? [],
    );

    for (const view of spec.views ?? []) {
      const closeView = perfSpan('table.view');
      const created = await createViewResource(
        store,
        table,
        view,
        columnRefs,
        tagRefs,
        pathNames,
      );
      closeView();
      viewSubjects.push(created.subject);
      views[view.key ?? view.name] = created.subject;

      if (view.default) {
        defaultViewSubject = created.subject;
      }
    }

    if (viewSubjects.length > 0) {
      const closeLink = perfSpan('table.linkViews', { n: viewSubjects.length });
      await table.push(dataBrowser.properties.tableViews, viewSubjects, true);

      if (defaultViewSubject) {
        await table.set(
          dataBrowser.properties.tableDefaultView,
          defaultViewSubject,
        );
      }

      await table.save();
      closeLink();
    }

    const rowSubjects: string[] = [];

    for (const row of spec.rows ?? []) {
      const closeRow = perfSpan('table.row');
      const rowResource = await store.newResource({
        parent: table.subject,
        isA: rowClass.subject,
        propVals: rowToPropVals(row, columnRefs, tagRefs, {
          lists,
          me: store.getAgent()?.subject,
        }),
      });
      await rowResource.save();
      closeRow();
      rowSubjects.push(rowResource.subject);
    }

    closeBuild();

    return {
      tableSubject: table.subject,
      classSubject: rowClass.subject,
      columns,
      tags,
      rowSubjects,
      views,
    };
  }
}
