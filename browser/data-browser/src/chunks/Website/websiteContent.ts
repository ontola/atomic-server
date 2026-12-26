// @wc-ignore-file
import {
  canonicalizeScheme,
  CollectionBuilder,
  commits,
  core,
  dataBrowser,
  Datatype,
  getEffectiveConstraint,
  isNotAvailableLocally,
  isNotFound,
  isTransportError,
  localizeText,
  server,
  StoreEvents,
  urls,
  type JSONValue,
  type LocalizedText,
  type Resource,
  type Store,
} from '@tomic/react';
import { loadedOwningDrive } from '@tomic/resource-ui/helpers/owningDrive';
import { hasDocumentContent } from '@tomic/resource-ui/chunks/RTE/readDocumentV2TiptapJson';
import {
  readOptionOverrides,
  type OptionOverrides,
} from '@tomic/resource-ui/components/Tag/optionOverrides';
import { buildFormatters } from '@tomic/resource-ui/helpers/dates/formatters';
import { markdownToPlainText } from '@tomic/resource-ui/helpers/markdown';
import { termLabel } from '@tomic/resource-ui/helpers/termLabel';
import { formatNumber } from '@tomic/table-page/TablePage/helpers/formatNumber';
import {
  readTableColumns,
  type TableColumnInfo,
} from '@tomic/table-page/TablePage/tableOps';
import { calendarDateToLocalDate } from '@tomic/ui/helpers/dates/calendarDate';

/** What a build read, to know when it has to be done again. */
export interface WebsiteSources {
  /** Every resource that was read, with a fingerprint of what was in it. */
  resources: Map<string, string>;
  /**
   * What those are in, up to the drive, with the place of each: something can
   * go to the Trash together with the folder it is in.
   */
  parents: Map<string, string>;
  /** Tables whose rows are shown: a new row counts as a change. */
  tables: Set<string>;
}

/** Something of the drive that a website shows, and so makes public. */
export interface ShownItem {
  subject: string;
  /** `name`: only what it is called, where something links to it. */
  kind: 'table' | 'resource' | 'document' | 'file' | 'name';
  title: string;
  /** The document that a picture is in. Such a picture has no place itself. */
  document?: string;
}

/** It was deleted or is in the Trash: reading it again does not help. */
export class WebsiteGoneError extends Error {}

/** A column of a table, or a property of any other resource. */
export interface WebsiteColumn {
  subject: string;
  name: string;
  datatype: Datatype;
  /** It holds files, which are shown as pictures. */
  isFile: boolean;
  /** The options in their own order, for a select column. */
  options?: { name: string; subject: string }[];
  property: Resource;
  overrides: OptionOverrides;
}

export interface WebsiteColumns {
  /** By the name it shows, its shortname or its subject. */
  find(reference: string): WebsiteColumn | undefined;
  names: string[];
}

const sameSubject = (a: string, b: string) =>
  canonicalizeScheme(a) === canonicalizeScheme(b);

const IGNORED: ReadonlySet<string> = new Set(Object.values(commits.properties));

/** Changes when what a website can show of a resource changes. */
function fingerprint(resource: Resource): string {
  const values = Object.entries(resource.getPropVals())
    .filter(([property]) => !IGNORED.has(property))
    .sort(([a], [b]) => (a < b ? -1 : 1));
  const text = hasDocumentContent(resource)
    ? [...(resource.getLoroDoc()?.oplogVersion().toJSON() ?? [])]
    : [];

  return JSON.stringify([values, text]);
}

const parentOf = (resource: Resource): string =>
  String(resource.get(core.properties.parent) ?? '');

/** What decides whether something in `resource` is in the Trash. */
const placeOf = (resource: Resource): string =>
  `${parentOf(resource)} ${resource.get(dataBrowser.properties.trashFolder) ?? ''}`;

/** Words of the drive itself, such as the options of a column. */
const SCHEMA: ReadonlySet<string> = new Set([
  dataBrowser.classes.tag,
  core.classes.class,
  core.classes.property,
  core.classes.datatype,
  core.classes.ontology,
]);

const isSchema = (resource: Resource): boolean =>
  resource.getClasses().length > 0 &&
  resource.getClasses().every(subject => SCHEMA.has(subject));

/**
 * The drive that something in `parent` belongs to. Reads all there is in
 * between, because a stored `drive` stays behind when a folder moves.
 * Undefined when that cannot be told.
 */
export async function driveAbove(
  store: Store,
  parent: string,
  onRead?: (resource: Resource) => void,
): Promise<string | undefined> {
  const seen = new Set<string>();
  let next = parent;

  while (next && !seen.has(next)) {
    seen.add(next);
    const resource = await store.getResource(next);

    if (resource.error || resource.loading) {
      // It may well be in the Trash: that is not known yet.
      if (
        isTransportError(resource.error) &&
        !isNotAvailableLocally(resource.error)
      )
        throw resource.error;

      return undefined;
    }

    onRead?.(resource);
    if (
      resource.hasClasses(server.classes.drive) ||
      sameSubject(resource.subject, store.getDrive() ?? '')
    )
      return resource.subject;
    next = parentOf(resource);
  }

  return undefined;
}

export type WebsiteReader = ReturnType<typeof websiteReader>;

/** Reads the data of one build from the store, each thing once. */
export function websiteReader(store: Store) {
  const sources: WebsiteSources = {
    resources: new Map(),
    parents: new Map(),
    tables: new Set(),
  };
  const columnsOf = new Map<string, Promise<WebsiteColumns>>();
  const drives = new Map<string, Promise<string | undefined>>();

  /** Throws when it cannot be read. For columns and the like: see `read`. */
  const load = async (subject: string): Promise<Resource> => {
    const key = store.normalizeSubject(subject);
    // Also when that fails: it may arrive later.
    if (!sources.resources.has(key)) sources.resources.set(key, '');
    const resource = await store.getResource(subject);

    if (store.isDestroyed(subject) || isNotFound(resource.error))
      throw new WebsiteGoneError(
        'It does not exist any more. Take it off the page.',
      );
    if (resource.error || resource.loading)
      throw resource.error ?? new Error('It is still loading.');
    sources.resources.set(key, fingerprint(resource));

    return resource;
  };

  /** What a page shows: also throws when it is in the Trash. */
  const read = async (subject: string): Promise<Resource> => {
    const resource = await load(subject);
    const parent = parentOf(resource);

    if (!drives.has(parent))
      drives.set(
        parent,
        driveAbove(store, parent, above =>
          sources.parents.set(
            store.normalizeSubject(above.subject),
            placeOf(above),
          ),
        ),
      );
    const drive =
      (await drives.get(parent)) ?? loadedOwningDrive(store, resource);

    if (store.isTrashed(resource, drive, { deep: true }))
      throw new WebsiteGoneError(
        `"${resource.title}" is in the Trash. Restore it, or take it off the page.`,
      );

    return resource;
  };

  const describeColumn = async (
    { subject, name, datatype, tags }: TableColumnInfo,
    classes: Resource[],
  ): Promise<WebsiteColumn> => {
    const options =
      tags &&
      Object.entries(tags).map(([option, tag]) => ({
        name: option,
        subject: tag,
      }));
    // Known already; read here to notice a new name.
    for (const option of options ?? [])
      await load(option.subject).catch(() => undefined);

    return {
      subject,
      name,
      datatype,
      options,
      property: await load(subject),
      overrides: Object.assign({}, ...classes.map(readOptionOverrides)),
      isFile:
        getEffectiveConstraint(
          store,
          classes.map(c => c.subject),
          subject,
        ).class === server.classes.file,
    };
  };

  /** A property as a column, by itself. */
  const propertyColumn = async (subject: string): Promise<WebsiteColumn> => {
    const property = await load(subject);
    const { datatype, shortname } = await store.getProperty(subject);

    return describeColumn(
      { subject, datatype, shortname, name: property.title },
      [],
    );
  };

  const findIn =
    (columns: WebsiteColumn[]) =>
    (reference: string): WebsiteColumn | undefined => {
      const wanted = reference.trim();
      const matches = (text: unknown) =>
        String(text).toLowerCase() === wanted.toLowerCase();

      return (
        columns.find(column => matches(column.name)) ??
        columns.find(column =>
          matches(column.property.get(core.properties.shortname)),
        ) ??
        columns.find(column => sameSubject(column.subject, wanted))
      );
    };

  const readColumns = async (rowClass: string): Promise<WebsiteColumns> => {
    const resource = await load(rowClass);
    const { columns } = await readTableColumns(store, resource);
    const all = await Promise.all(
      columns.map(column => describeColumn(column, [resource])),
    );
    // Every row has one, whether or not its class says so.
    if (!all.some(column => column.subject === core.properties.name))
      all.unshift(await propertyColumn(core.properties.name));

    return { names: all.map(column => column.name), find: findIn(all) };
  };

  const classColumns = (rowClass: string): Promise<WebsiteColumns> => {
    if (!columnsOf.has(rowClass))
      columnsOf.set(rowClass, readColumns(rowClass));

    return columnsOf.get(rowClass)!;
  };

  /** The rows of a table in the order the table has them, and its columns. */
  const readTable = async (subject: string) => {
    const table = await read(subject);
    const rowClass = table.get(core.properties.classtype);
    if (
      !table.hasClasses(dataBrowser.classes.table) ||
      typeof rowClass !== 'string'
    )
      throw new Error('It is not a table.');

    sources.tables.add(store.normalizeSubject(subject));
    const columns = await classColumns(rowClass);
    const query = new CollectionBuilder(store)
      .setProperty(core.properties.parent)
      .setValue(subject)
      .addFilter({ property: core.properties.isA, value: rowClass })
      .setSortBy(dataBrowser.properties.sortOrder)
      .setPageSize(500);
    const drive = loadedOwningDrive(store, table);
    if (drive) query.setDrive(drive);
    const members = await query.build({ throwOnError: true }).getAllMembers();
    const rows = await Promise.all(
      members.map(member =>
        read(member).catch((error: Error) => {
          if (error instanceof WebsiteGoneError) return undefined;
          throw new Error(`A row could not be read. ${error.message}`, {
            cause: error,
          });
        }),
      ),
    );

    return { table, columns, rows: rows.filter(row => row !== undefined) };
  };

  /** The columns of the classes of a resource, and what else it holds. */
  const resourceColumns = async (
    resource: Resource,
  ): Promise<WebsiteColumns> => {
    const all = await Promise.all(resource.getClasses().map(classColumns));

    const findInClasses = (reference: string) => {
      for (const columns of all) {
        const column = columns.find(reference);
        if (column) return column;
      }
    };

    const own = await Promise.all(
      Object.keys(resource.getPropVals())
        .filter(property => !IGNORED.has(property) && !findInClasses(property))
        .map(property => propertyColumn(property).catch(() => undefined)),
    );
    const findOwn = findIn(own.filter(column => column !== undefined));

    return {
      names: [...new Set(all.flatMap(columns => columns.names))],
      find: reference => findInClasses(reference) ?? findOwn(reference),
    };
  };

  /** What people know a resource by; undefined when it has no name. */
  const titleOf = async (
    subject: string,
    overrides: OptionOverrides,
    onName?: (resource: Resource) => void,
  ): Promise<string | undefined> => {
    const resource = await read(subject).catch((error: unknown) => {
      if (onName && error instanceof WebsiteGoneError) throw error;

      return undefined;
    });
    const own = resource?.title;
    const label = termLabel(
      subject,
      own === resource?.subject ? undefined : own,
      overrides,
    );
    if (resource && label !== undefined && label === own && !isSchema(resource))
      onName?.(resource);

    return label;
  };

  /**
   * A value as the texts a person reads, more than one for a list. With
   * `onName` they are for the page: it is told whose names they are, and what
   * is gone is an error.
   */
  const texts = async (
    value: JSONValue,
    column: WebsiteColumn,
    lang: string,
    onName?: (resource: Resource) => void,
  ): Promise<(string | undefined)[]> => {
    if (value === undefined || value === null || value === '') return [];

    const setting = <T>(property: string) =>
      column.property.get(property) as T | undefined;
    const { constraints } = urls.properties;

    const date = (moment: Date, withTime: boolean) => {
      const formatters = buildFormatters(withTime, lang);

      return [
        (setting(constraints.dateFormat) ===
        urls.instances.dateFormats.localNumeric
          ? formatters.numericDateFormatter
          : formatters.longDateFormatter
        ).format(moment),
      ];
    };

    switch (column.datatype) {
      case Datatype.ATOMIC_URL:

      case Datatype.RESOURCEARRAY:
        return Promise.all(
          subjectsIn(value).map(subject =>
            titleOf(subject, column.overrides, onName),
          ),
        );
      case Datatype.BOOLEAN:
        return [value === true ? '✓' : '✗'];

      case Datatype.DATE: {
        const day = calendarDateToLocalDate(value);

        return day ? date(day, false) : [String(value)];
      }

      case Datatype.TIMESTAMP:
        return date(new Date(Number(value)), true);

      case Datatype.INTEGER:

      case Datatype.FLOAT: {
        const digits =
          column.datatype === Datatype.INTEGER
            ? 0
            : setting<number>(constraints.decimalPlaces);
        const formatting = setting<string>(constraints.numberFormatting);

        // A year or a house number has no thousands separator.
        if (!formatting && !digits && /^-?\d{1,4}$/.test(String(value)))
          return [String(value)];

        return [
          formatNumber(
            Number(value),
            digits,
            formatting,
            setting(dataBrowser.properties.currency),
            lang,
          ),
        ];
      }

      case Datatype.MARKDOWN:
        return [markdownToPlainText(String(value))];
      case Datatype.LOCALIZEDTEXT:
        return [localizeText(value as LocalizedText, lang)];
      default:
        return [typeof value === 'object' ? JSON.stringify(value) : `${value}`];
    }
  };

  return { store, sources, read, readTable, resourceColumns, texts };
}

export function subjectsIn(value: JSONValue): string[] {
  return (Array.isArray(value) ? value : [value]).filter(
    item => typeof item === 'string',
  );
}

/** The rows for which `Column=Value` holds. */
export async function filterRows(
  rows: Resource[],
  column: WebsiteColumn,
  wanted: string,
  reader: WebsiteReader,
  lang: string,
): Promise<Resource[]> {
  const same = (text: string | undefined) =>
    text?.trim().toLowerCase() === wanted.trim().toLowerCase();
  const kept = await Promise.all(
    rows.map(async row => {
      const value = row.get(column.subject) as JSONValue;
      if (column.datatype === Datatype.BOOLEAN)
        return same(String(value === true));
      if (value === undefined || value === null) return same('');
      const stored = Array.isArray(value) ? value : [value];

      return (
        stored.some(item => same(String(item))) ||
        (await reader.texts(value, column, lang)).some(same)
      );
    }),
  );

  return rows.filter((_, index) => kept[index]);
}

/** Rows without a value come last, whichever way it is sorted. */
export async function sortRows(
  rows: Resource[],
  column: WebsiteColumn,
  descending: boolean,
  reader: WebsiteReader,
  lang: string,
): Promise<Resource[]> {
  const keyed = await Promise.all(
    rows.map(async row => {
      const value = row.get(column.subject) as JSONValue;
      const [first] = subjectsIn(value);
      const position =
        first === undefined
          ? -1
          : (column.options?.findIndex(o => sameSubject(o.subject, first)) ??
            -1);
      const key =
        position >= 0
          ? position
          : typeof value === 'number' || typeof value === 'boolean'
            ? Number(value)
            : column.datatype === Datatype.DATE
              ? (value as string | undefined)
              : (await reader.texts(value, column, lang))[0];

      return { row, key };
    }),
  );
  const collator = new Intl.Collator(lang, { numeric: true });

  return keyed
    .sort((a, b) => {
      const missing = Number(a.key === undefined) - Number(b.key === undefined);
      if (missing || a.key === undefined) return missing;
      const order =
        typeof a.key === 'number' && typeof b.key === 'number'
          ? a.key - b.key
          : collator.compare(String(a.key), String(b.key));

      return descending ? -order : order;
    })
    .map(({ row }) => row);
}

/**
 * Calls back when something a build has read changes, a table gets a row or
 * loses one. Returns how to stop.
 */
export function watchSources(
  store: Store,
  sources: WebsiteSources,
  onChange: () => void,
): () => void {
  const known = new Map(sources.resources);
  const parents = new Map(sources.parents);

  const check = (resource: Resource) => {
    if (resource.loading) return;
    const subject = store.normalizeSubject(resource.subject);
    const parent = resource.get(core.properties.parent);
    const above = parents.get(subject);

    if (!resource.error && above !== undefined && above !== placeOf(resource)) {
      parents.set(subject, placeOf(resource));

      return onChange();
    }

    if (
      !known.has(subject) &&
      !(
        typeof parent === 'string' &&
        sources.tables.has(store.normalizeSubject(parent))
      )
    )
      return;
    // Reading a table announces every row again, changed or not.
    const now = resource.error ? '' : fingerprint(resource);
    if (known.get(subject) === now) return;
    known.set(subject, now);
    onChange();
  };

  const stops = [
    store.on(StoreEvents.ResourceUpdated, check),
    store.on(StoreEvents.ResourceManuallyCreated, check),
    store.on(StoreEvents.ResourceRemoved, subject => {
      if (known.delete(store.normalizeSubject(subject))) onChange();
    }),
  ];

  // What changed since the build read it.
  for (const subject of [
    ...sources.resources.keys(),
    ...sources.parents.keys(),
  ]) {
    const resource = store.resources.get(subject);
    if (resource) check(resource);
  }

  return () => stops.forEach(stop => stop());
}
