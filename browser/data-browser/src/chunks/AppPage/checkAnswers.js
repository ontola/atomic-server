// @wc-ignore-file
/**
 * What an app is told while it is being checked: definitions, a store that
 * exists only for the check, and no data. Plain JS without imports, because
 * two hosts run this file: the app's own check (`checkBridge.ts`, which has
 * the reasons) and the server's (`app check`, `plugin-runtime/src/check.js`).
 */

/** Refusals say this, so a verdict can tell them from a fault in the app. */
export const CHECK_NO_DATA_MESSAGE =
  'Not available while the app is being checked: the check runs without access to data.';

/** Both hosts of an app say this. */
export const OUTSIDE_APP_MESSAGE =
  'This app may only write its own data. Writing here needs rights its key does not have.';

const PROPERTIES = 'https://atomicdata.dev/properties/';
const PARENT = `${PROPERTIES}parent`;
const IS_A = `${PROPERTIES}isA`;
const RIGHTS = [
  PARENT,
  ...['read', 'write', 'append'].map(name => PROPERTIES + name),
];

/** Where a resource is, what it is and who may reach it: not values that an app
 *  gives to what it makes. */
export const PLACE_AND_RIGHTS = [IS_A, ...RIGHTS, `${PROPERTIES}drive`];

/** What a form has no field for (`NON_ESSENTIAL_PROPS`). */
const NOT_IN_A_FORM = [
  ...PLACE_AND_RIGHTS,
  ...['localId', 'lastCommit', 'subresources', 'genesis'].map(
    name => PROPERTIES + name,
  ),
];

/** Why a form cannot begin with a value for `property`, or undefined when it
 *  can. A computed column has no field either. Both hosts of an app say this. */
export const formMistake = (property, isComputed) =>
  isComputed || NOT_IN_A_FORM.includes(property)
    ? `propVals cannot have ${property}`
    : undefined;

/** Both hosts of an app say this. */
export const ownRightsMistake = property =>
  `An app may not change its own ${property}: only the person does`;

const FILE = 'https://atomicdata.dev/classes/File';
const CREATED_AT = `${PROPERTIES}createdAt`;
const CONSTRAINTS = `${PROPERTIES}constraints`;
const DATATYPES = 'https://atomicdata.dev/datatypes/';
/** The datatypes of what every resource can have. */
const BUILT_IN = {
  [`${PROPERTIES}name`]: `${DATATYPES}string`,
  [`${PROPERTIES}description`]: `${DATATYPES}markdown`,
  [PARENT]: `${DATATYPES}atomicURL`,
  [IS_A]: `${DATATYPES}resourceArray`,
  [CREATED_AT]: `${DATATYPES}timestamp`,
};

/** How the subject of what an app makes in the check starts. */
const MADE = 'atomic:made-in-the-check-';
/** And of the made-up rows of a table that is not the app's. */
const MADE_UP = 'atomic:made-up-row-';
const MADE_UP_ROWS = 3;
const DAY = 86_400_000;
/** Bounds an app that writes in a loop. */
const MAX_WRITES = 500;
/** As the hosts have them. */
const MAX_INTENTS = 200;
const MAX_QUERY = 500;

/** Options named in an error; a list longer than this is read elsewhere. */
const MOST_OPTIONS = 12;

/**
 * Why `value` was refused for a select column, in words that say what to write
 * instead, or undefined when the column is not a select or the value has the
 * right form. The bare "Not an array" left a model that wrote an option's name
 * guessing. Both hosts of an app say this.
 */
export function selectMistake({ name, options, single }, value) {
  if (options.length === 0) return undefined;
  if (Array.isArray(value) && value.every(isSubject)) return undefined;

  const listed = options
    .slice(0, MOST_OPTIONS)
    .map(option => `${JSON.stringify(option.name)} = ${option.subject}`);
  const more = options.length - listed.length;

  return `"${name}" is a select column: write an array with the subject of ${single ? 'one option' : 'each option'}, ["<subject>"], not ${JSON.stringify(value)}. Its options: ${listed.join(', ')}${more > 0 ? `, and ${more} more` : ''}`;
}

/** What each datatype takes, by the end of its subject. */
const TAKES = {
  string: 'text, like "Oma"',
  markdown: 'text, like "Oma"',
  slug: 'lowercase letters, digits and dashes, like "my-row"',
  uri: 'a link, like "https://example.com"',
  integer: 'a whole number, like 5',
  float: 'a number, like 2.5',
  boolean: 'true or false',
  date: 'a date as text, like "2026-12-26"',
  timestamp: 'milliseconds, like Date.now()',
  atomicURL: 'one subject, "<subject>"',
  resourceArray: 'a list of subjects, ["<subject>"]',
};

/**
 * Why `value` was refused for a column that is not a select, in words that say
 * what to write instead, or undefined for a datatype without a simple form.
 * Only for a value that was refused. Both hosts of an app say this.
 */
export function datatypeMistake({ name, datatype }, value) {
  const takes = TAKES[String(datatype).replace(DATATYPES, '')];

  return (
    takes && `"${name}" takes ${takes}, not ${JSON.stringify(value) ?? value}`
  );
}

/**
 * Why nothing can be stored under `property`, or undefined when it can: it is
 * not the subject of one. Mostly the text "undefined", from a column looked up
 * by a name it does not have. Both hosts of an app say this.
 */
export function propertyMistake(property) {
  return isSubject(property)
    ? undefined
    : `"${property}" is not a property. A value is set by the subject of its property; store.getColumns(rowClass) has those by the name of the column.`;
}

/** Why a number is out of the range of its column, or undefined when it is not. */
const rangeMistake = (name, { minimum, maximum }, value) =>
  typeof value !== 'number' || !(value < minimum || value > maximum)
    ? undefined
    : `"${name}" takes a number ${[
        ...(minimum === undefined ? [] : [`of at least ${minimum}`]),
        ...(maximum === undefined ? [] : [`of at most ${maximum}`]),
      ].join(' and ')}, not ${value}`;

/** Whether an app stopped on a text that it wants to be JSON, a date or a
 *  number: a made-up value may be one it never writes. Both checks use this. */
export const isAboutExample = message =>
  /JSON|Unexpected token|SyntaxError|Invalid (time|date)|Date value is NaN|not allowed/i.test(
    message,
  );

/** Whether an app stopped on a column that a table does not have (`viewClient.js`
 *  says so): its own mistake, whatever the check could answer. Both checks use
 *  this. */
export const isUnknownColumn = message =>
  message.includes('There is no column "');

const MAX_PREFERENCE = 16_384;

/** Why `value` cannot be a preference, or undefined when it can. Both hosts of
 *  an app say this. */
export function preferenceMistake(value) {
  const text = typeof value === 'string' ? value : JSON.stringify(value);
  if (text?.length <= MAX_PREFERENCE) return undefined;

  return `Invalid app preference value: it takes text, a number, true, false, a list or an object, of at most ${MAX_PREFERENCE} characters, and null to remove it. This was ${text ? `${text.length} characters` : typeof value}.`;
}

/** What an app asks to change a row. */
const WRITES = ['create', 'save', 'destroy', 'apply', 'form'];

const isSubject = value =>
  typeof value === 'string' &&
  /^(https?:\/\/|atomic:|did:|internal:|\/)/.test(value);

const isRecord = value =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

/**
 * Answers the requests of one checked app.
 *
 * `known` is all there is to see, and holds nothing of the person's:
 * `app` (its subject), `data` (what `getData()` answers) and `resources`, the
 * definitions by subject. What the app writes is kept in here, on top of
 * those, and goes away with the check. Of `outside`, tables that are not the
 * app's, it gets rows that are made up from those same definitions. `filled`:
 * of its own tables too, as if somebody used it before.
 *
 * `validate(datatype, value)` throws for a value the real host would refuse.
 * `changed(subject)` is told what a `subscribe` would hear.
 */
export function checkHost(known, { validate, changed } = {}) {
  const { app, data } = known;
  const resources = new Map(Object.entries(known.resources ?? {}));
  const removed = new Set();
  const preferences = {};
  const watched = new Set();
  /** What each `apply` replaced, for `undo`. */
  let applied = [];
  let made = 0;
  /** What the app stored in this check, by subject. */
  const files = new Map();
  let writes = 0;
  let limited = false;

  if (!resources.has(app)) resources.set(app, {});

  const outside = known.outside ?? [];
  const own = [data, ...Object.values(data?.tables ?? {})]
    .filter(each => resources.has(each?.table) && each.rowClass)
    .filter(
      ({ table }, at, all) => all.findIndex(e => e.table === table) === at,
    );
  /** The tables that have made-up rows. */
  const withRows = known.filled ? [...outside, ...own] : outside;
  /** Whether it looked for its own rows, and whether it asked to write any. */
  let usesOwn = false;
  let wrote = false;
  /** The tables whose made-up rows the app was given. */
  const madeUp = new Set();
  /** The tables of which it wrote a row, and the person has to say yes first. */
  const asksFor = new Set();
  /** What the app was seen doing with rows, by table. */
  const seen = new Map();

  const sees = (table, what) => {
    if (!seen.has(table)) seen.set(table, new Set());
    seen.get(table).add(what);
  };

  /** The made-up rows it changed. */
  const changedRows = new Set();
  for (const { table, rowClass } of withRows) makeUpRows(table, rowClass);

  /** Rows of a table that is not here, from the definitions alone. */
  function makeUpRows(table, rowClass) {
    const { [`${PROPERTIES}requires`]: required = [], ...definition } =
      resources.get(rowClass) ?? {};
    const columns = [
      ...required,
      ...(definition[`${PROPERTIES}recommends`] ?? []),
    ].filter(column => resources.has(column));

    return Array.from({ length: MADE_UP_ROWS }, (_, index) => {
      const nr = index + 1;
      const subject = madeUpSubject(table, nr);
      const examples = columns.map(column => [
        column,
        exampleOf(column, nr, [rowClass]),
      ]);
      resources.set(subject, {
        ...Object.fromEntries(
          examples.filter(([, value]) => value !== undefined),
        ),
        [IS_A]: [rowClass],
        [PARENT]: table,
        [CREATED_AT]: Date.now() - nr * DAY,
      });

      return subject;
    });
  }

  function madeUpSubject(table, nr) {
    const before = withRows.findIndex(each => each.table === table);

    return `${MADE_UP}${before * MADE_UP_ROWS + nr}`;
  }

  /** A value a column takes, or none when that cannot be told. */
  function exampleOf(column, nr, classes) {
    const definition = resources.get(column);
    const datatype = definition[`${PROPERTIES}datatype`];
    const [option] = selectColumn(column).options;
    const other = withRows.find(
      each => each.rowClass === definition[`${PROPERTIES}classtype`],
    );
    const linked = option?.subject ?? (other && madeUpSubject(other.table, nr));
    const day = Date.now() - nr * DAY;
    const { minimum = -Infinity, maximum = Infinity } = rangeOf(
      column,
      classes,
    );
    const within = number => Math.max(minimum, Math.min(maximum, number));
    const value = {
      string: `Example ${nr}`,
      markdown: `Example ${nr}`,
      slug: `example-${nr}`,
      uri: `https://example.com/${nr}`,
      integer: within(nr),
      float: within(nr + 0.5),
      boolean: nr === 1,
      date: new Date(day).toISOString().slice(0, 10),
      timestamp: day,
      atomicURL: linked,
      resourceArray: linked ? [linked] : undefined,
    }[String(datatype).replace(DATATYPES, '')];

    try {
      if (value !== undefined) validate?.(datatype, value);
    } catch {
      return undefined;
    }

    return value;
  }

  /** For what the real host might well do: the check just cannot. */
  const refuse = () => {
    limited = true;
    throw new Error(CHECK_NO_DATA_MESSAGE);
  };

  /** For what the real host refuses too. */
  const invalid = message => {
    if (!data) refuse();
    throw new Error(message);
  };

  function find(subject) {
    if (!isSubject(subject))
      invalid(
        subject === undefined || subject === null || subject === ''
          ? 'subject is required'
          : `Not a subject: ${subject}`,
      );
    if (removed.has(subject)) invalid(`${subject} was deleted`);

    return resources.get(subject) ?? refuse();
  }

  /** What the host calls a resource in its own windows, never its subject. */
  const labelOf = subject => {
    const { title, props } = read(subject);
    const [rowClass] = props[IS_A] ?? [];

    return title !== subject
      ? title
      : resources.has(rowClass)
        ? labelOf(rowClass)
        : '…';
  };

  const read = subject => {
    const props = find(subject);

    return {
      subject,
      title: String(
        props[`${PROPERTIES}name`] ??
          props[`${PROPERTIES}shortname`] ??
          subject,
      ),
      // A copy: the app may change what it gets.
      props: JSON.parse(JSON.stringify(props)),
      loading: false,
    };
  };

  /** The limits that the class of a row puts on a column. */
  function rangeOf(property, classes = []) {
    return (
      classes
        .map(each => resources.get(each)?.[CONSTRAINTS]?.[property])
        .find(Boolean) ?? {}
    );
  }

  /** A select column as {@link selectMistake} takes it. */
  function selectColumn(property) {
    const definition = resources.get(property) ?? {};
    const limits = [...resources.values()]
      .map(each => each[CONSTRAINTS]?.[property])
      .find(each => each?.enum);

    const nameOf = subject => {
      const { [`${PROPERTIES}name`]: name, [`${PROPERTIES}shortname`]: slug } =
        resources.get(subject) ?? {};

      return name ?? slug ?? subject;
    };

    return {
      name: nameOf(property),
      single: limits?.maxItems === 1,
      options: (
        limits?.enum ??
        definition[`${PROPERTIES}allowsOnly`] ??
        []
      ).map(subject => ({ subject, name: nameOf(subject) })),
    };
  }

  /** The values of a write, each checked against its property, and the limits
   *  of `classes`. */
  function values(given = {}, classes) {
    if (!isRecord(given)) invalid('propVals must be an object');
    const kept = {};

    for (const [property, value] of Object.entries(given)) {
      if (value === undefined) continue;
      const mistake = propertyMistake(property);
      if (mistake) invalid(mistake);
      const definition = resources.get(property);
      if (!definition && !property.startsWith('https://atomicdata.dev/'))
        refuse();
      const datatype =
        definition?.[`${PROPERTIES}datatype`] ?? BUILT_IN[property];

      try {
        if (datatype) validate?.(datatype, value);
      } catch (e) {
        invalid(
          selectMistake(selectColumn(property), value) ??
            datatypeMistake(
              { name: selectColumn(property).name, datatype },
              value,
            ) ??
            `Error validating ${definition?.[`${PROPERTIES}shortname`] ?? property} with value ${JSON.stringify(value)}: ${e.message}`,
        );
      }

      const tooFar = rangeMistake(
        selectColumn(property).name,
        rangeOf(property, classes),
        value,
      );
      if (tooFar) invalid(tooFar);
      kept[property] = value;
    }

    return kept;
  }

  /** Every write ends here. `props` undefined takes the resource away. */
  function put(subject, props) {
    if (++writes > MAX_WRITES) refuse();
    const parents = [resources.get(subject)?.[PARENT], props?.[PARENT]];

    if (props) {
      resources.set(subject, props);
      removed.delete(subject);
    } else {
      resources.delete(subject);
      removed.add(subject);
    }

    for (const each of new Set([subject, ...parents]))
      if (watched.has(each)) changed?.(each);
  }

  const newSubject = () => `${MADE}${++made}`;

  /**
   * As the real host, before it looks at the values: of a table that is not
   * the app's only the rows, and only when the person lets it or can be asked.
   * `isA` of a new row, and `given` as what is written.
   */
  function refuseOutside(subject, given = {}, isA) {
    const table = isA ? subject : resources.get(subject)?.[PARENT];
    const found = outside.find(each => each.table === table);
    if (!found && !outside.some(each => each.table === subject)) return;

    if (
      !found ||
      !(found.writable || found.asks) ||
      (isA && ![isA].flat().includes(found.rowClass)) ||
      RIGHTS.some(right => right in given && !(isA && given[right] === subject))
    )
      invalid(OUTSIDE_APP_MESSAGE);
    if (!found.writable) asksFor.add(table);
    if (!isA) changedRows.add(subject);
  }

  function create(subject, { parent = app, isA, propVals }) {
    refuseOutside(parent, propVals, isA ?? []);
    add(subject, parent, isA, propVals);
  }

  function add(subject, parent, isA, propVals) {
    // Known means: the app, something of it, or made by it just now.
    find(parent);
    const classes = [isA ?? []].flat();
    put(subject, {
      ...values({ [IS_A]: classes, ...propVals }, classes),
      [PARENT]: parent,
      [CREATED_AT]: Date.now(),
    });
    sees(parent, 'add');
  }

  function change(subject, propVals, remove = []) {
    refuseOutside(subject, propVals);
    const right =
      subject === app &&
      RIGHTS.find(each => each in (propVals ?? {}) || remove.includes(each));
    if (right) invalid(ownRightsMistake(right));
    edit(subject, propVals, remove);
  }

  function edit(subject, propVals, remove) {
    const before = find(subject);
    const props = { ...before, ...values(propVals, before[IS_A]) };
    // The date it was made on is signed: an app does not change it.
    if (before[CREATED_AT]) props[CREATED_AT] = before[CREATED_AT];
    for (const property of remove) delete props[property];
    put(subject, props);
    sees(props[PARENT], 'change');
  }

  /**
   * The form of the host, for a frame that draws it itself (`checkForm.js`):
   * what its fields are, and saving them. A person saves it, so a table that
   * is not the app's needs no right of the app.
   */
  function form({
    check,
    subject,
    class: classSubject,
    parent,
    propVals = {},
    values: given = {},
  }) {
    // Not drawn: closed without an answer.
    if (check === undefined) return null;
    const row = subject ? find(subject) : propVals;
    const table = subject ? row[PARENT] : (parent ?? app);
    const rowClass =
      classSubject ?? find(table)[`${PROPERTIES}classtype`] ?? row[IS_A]?.[0];

    for (const property of Object.keys(subject ? {} : propVals)) {
      if (propVals[property] === undefined) continue;
      const mistake = formMistake(
        property,
        resources.get(property)?.[`${PROPERTIES}isDynamic`],
      );
      if (mistake) throw new Error(mistake);
    }

    const fields = fieldsOf(rowClass, row, subject ? {} : propVals);

    if (check === 'fields')
      return {
        title: subject
          ? `Edit ${labelOf(subject)}`
          : `New ${read(rowClass).title}`,
        fields,
        buttons: known.buttons,
      };

    const filled = Object.fromEntries(
      Object.entries(given).filter(([, value]) => value !== undefined),
    );

    if (subject) {
      edit(
        subject,
        filled,
        fields
          .map(({ property }) => property)
          .filter(property => !(property in filled)),
      );
      if (outside.some(each => each.table === table)) changedRows.add(subject);

      return subject;
    }

    const added = newSubject();
    add(added, table, [rowClass], filled);

    return added;
  }

  /** The fields of the host's form, by the labels it gives them: the columns,
   *  and what else it begins with. */
  function fieldsOf(rowClass, row, begin) {
    const {
      [`${PROPERTIES}requires`]: required = [],
      [`${PROPERTIES}recommends`]: more = [],
      [CONSTRAINTS]: limits = {},
    } = find(rowClass);

    const others = Object.keys(values(begin));

    return [...new Set([...required, ...more, ...others])].flatMap(property => {
      const definition =
        resources.get(property) ??
        (BUILT_IN[property] && {
          [`${PROPERTIES}datatype`]: BUILT_IN[property],
          [`${PROPERTIES}shortname`]: property.replace(PROPERTIES, ''),
        });
      // The host calculates it.
      if (!definition || definition[`${PROPERTIES}isDynamic`]) return [];
      const type = String(definition[`${PROPERTIES}datatype`]).replace(
        DATATYPES,
        '',
      );
      const slug = String(definition[`${PROPERTIES}shortname`]);
      const select = selectColumn(property);
      const linked =
        limits[property]?.class ?? definition[`${PROPERTIES}classtype`];
      const isLink = type === 'atomicURL' || type === 'resourceArray';

      return [
        {
          property,
          name: slug,
          // Where the language of the person is known, as the form shows it.
          label:
            known.labels?.[property] ??
            definition[`${PROPERTIES}name`] ??
            slug.charAt(0).toUpperCase() + slug.slice(1).replaceAll('-', ' '),
          type,
          required: required.includes(property),
          many:
            type === 'resourceArray' &&
            !select.single &&
            limits[property]?.maxItems !== 1,
          options: isLink
            ? optionsOf(select, linked, row[property])
            : undefined,
          value: row[property],
          example: resources.has(property)
            ? exampleOf(property, 1, [rowClass])
            : type === 'string'
              ? 'Example'
              : undefined,
        },
      ];
    });
  }

  /** What a field with links offers: the options of a select or the rows it can
   *  link to, and always what it has. */
  function optionsOf(select, linked, value) {
    const offered =
      select.options.length > 0
        ? select.options.map(({ subject }) => subject)
        : [...resources]
            .filter(([subject, props]) =>
              linked
                ? props[IS_A]?.includes(linked)
                : // The search box of the host finds everything then.
                  subject.startsWith(MADE) || subject.startsWith(MADE_UP),
            )
            .map(([subject]) => subject);

    return [...new Set([...offered, ...[value ?? []].flat()])].map(subject => ({
      value: subject,
      label: resources.has(subject) ? labelOf(subject) : '…',
    }));
  }

  function destroy(subject) {
    refuseOutside(subject);
    const { [PARENT]: parent } = find(subject);
    sees(parent, 'delete');
    const children = [...resources].filter(([, p]) => p[PARENT] === subject);
    put(subject, undefined);
    for (const [child] of children) if (resources.has(child)) destroy(child);
  }

  /** All of it, or none: a mistake puts back what went before it. */
  function apply(intents) {
    if (!Array.isArray(intents)) invalid('intents must be a list');
    if (intents.length > MAX_INTENTS)
      invalid(`at most ${MAX_INTENTS} intents in one apply`);
    const before = new Map(resources);
    const gone = new Set(removed);
    const subjects = {};

    for (const intent of intents)
      if (intent?.op === 'create' && intent.localId)
        subjects[intent.localId] = newSubject();

    const local = value => {
      if (Array.isArray(value)) return value.map(local);
      if (typeof value !== 'string' || !value.startsWith('local:'))
        return value;

      return (
        subjects[value.slice(6)] ??
        invalid(`Nothing in this apply has the localId of ${value}`)
      );
    };

    const all = given =>
      isRecord(given)
        ? Object.fromEntries(
            Object.entries(given).map(([key, value]) => [key, local(value)]),
          )
        : given;

    const run = {
      create: ({ localId, parent, isA, set }) => {
        // As the real host.
        if (!localId) invalid('create needs a localId');
        if (!parent) invalid('create needs a parent');
        create(subjects[localId], {
          parent: local(parent),
          isA: local(isA),
          propVals: all(set),
        });
      },
      set: ({ subject, set }) => change(local(subject), all(set)),
      remove: ({ subject, properties }) =>
        change(local(subject), {}, properties),
      destroy: ({ subject }) => destroy(local(subject)),
    };

    try {
      // Links resolve in any order, also to a parent made later on.
      for (const subject of Object.values(subjects)) resources.set(subject, {});

      for (const intent of intents)
        (Object.hasOwn(run, intent?.op ?? '') ? run[intent.op] : unknownIntent)(
          intent,
        );
    } catch (e) {
      resources.clear();
      for (const [subject, props] of before) resources.set(subject, props);
      removed.clear();
      for (const subject of gone) removed.add(subject);

      if (e.message === CHECK_NO_DATA_MESSAGE) throw e;
      throw new Error(`Nothing was changed: ${e.message}`);
    }

    const touched = [...new Set([...before.keys(), ...resources.keys()])]
      .filter(subject => before.get(subject) !== resources.get(subject))
      .map(subject => [subject, before.get(subject)]);
    // As on the real host: what was deleted does not come back.
    applied = intents.some(({ op }) => op === 'destroy')
      ? []
      : [...applied, touched];

    return { subjects };
  }

  const unknownIntent = intent =>
    invalid(
      `an intent is a create, set, remove or destroy, not ${JSON.stringify(intent?.op)}`,
    );

  function undo() {
    const last = applied.pop();
    for (const [subject, props] of last ?? []) put(subject, props);

    return !!last;
  }

  const has = (props, { property, value }) => {
    const held = props[property];
    if (value === undefined) return held !== undefined;

    return [held].flat().some(each => String(each) === String(value));
  };

  /** Rows are what the app made itself, and what was made up for a table that
   *  is not its own: a new app has none. */
  function query({
    property,
    value,
    filters,
    sortBy,
    sortDesc,
    page,
    pageSize,
  }) {
    const wanted = [
      ...(property ? [{ property, value }] : []),
      ...(Array.isArray(filters) ? filters : []),
    ];
    if (wanted.length === 0) invalid('a query needs a property or a filter');
    // About something outside the app: that may well exist.
    if (!wanted.some(each => resources.has(each.value))) limited = true;

    const found = [...resources]
      .filter(([, props]) => wanted.every(each => has(props, each)))
      .sort(([, a], [, b]) => order(a[sortBy], b[sortBy], sortDesc))
      .map(([subject]) => subject);
    found.forEach(noteMadeUp);
    if (page === undefined) return found.slice(0, MAX_QUERY);

    return found.slice(
      page * (pageSize ?? 100),
      (page + 1) * (pageSize ?? 100),
    );
  }

  function noteMadeUp(subject) {
    if (subject.startsWith(MADE_UP)) madeUp.add(resources.get(subject)[PARENT]);
  }

  function search({ text, isA }) {
    // Words are matched differently for real.
    limited = true;
    const classes = [isA ?? []].flat();

    const found = [...resources]
      .filter(
        ([subject, props]) =>
          (subject.startsWith(MADE) || subject.startsWith(MADE_UP)) &&
          (classes.length === 0 ||
            classes.some(each => props[IS_A]?.includes(each))) &&
          JSON.stringify(Object.values(props))
            .toLowerCase()
            .includes(String(text).toLowerCase()),
      )
      .map(([subject]) => subject);
    found.forEach(noteMadeUp);

    return found;
  }

  /** A file is kept as it was given, as long as the check lasts. */
  function upload(file) {
    if (typeof file?.arrayBuffer !== 'function' || !file.name)
      invalid('Select a file to upload');
    const subject = newSubject();
    put(subject, {
      [`${PROPERTIES}name`]: file.name,
      [`${PROPERTIES}filename`]: file.name,
      [`${PROPERTIES}mimetype`]: file.type || 'application/octet-stream',
      [`${PROPERTIES}filesize`]: file.size,
      [IS_A]: [FILE],
      [PARENT]: app,
      [CREATED_AT]: Date.now(),
    });
    files.set(subject, file);

    return subject;
  }

  /** Of a file that the person has there is nothing here. */
  function readFile(subject) {
    find(subject);

    return files.get(subject) ?? refuse();
  }

  function setPreference({ key, value }) {
    if (typeof key !== 'string' || key === '')
      invalid('Invalid app preference key');
    const mistake = preferenceMistake(value);
    if (mistake) invalid(mistake);
    if (value === null) delete preferences[key];
    else preferences[key] = JSON.parse(JSON.stringify(value));

    return null;
  }

  function handle(request) {
    const { op, subject } = request;
    if (WRITES.includes(op)) wrote = true;

    switch (op) {
      case 'app':
        return app;

      // Nobody: who is looking is not the app's to know yet.
      case 'context':
        return { subject: app, agent: 'atomic:agent:nobody' };

      case 'data':
        usesOwn = true;
        // Without a table to know about, no mistake after this is certainly
        // the app's.
        if (!data) limited = true;

        return data ?? { table: app };

      case 'environment':
        return { locale: known.locale ?? 'en', placement: 'page' };

      case 'getPreferences':
        return { ...preferences };

      case 'setPreference':
        return setPreference(request);

      case 'get':
        if (request.unasked && known.rows?.[subject]) {
          const { table, rowClass } = known.rows[subject];

          return {
            subject,
            title: subject,
            props: { [IS_A]: [rowClass], [PARENT]: table },
          };
        }

        if (request.unasked && !resources.has(subject))
          throw new Error(CHECK_NO_DATA_MESSAGE);

        return read(subject);

      case 'getMany':
        return (Array.isArray(request.subjects) ? request.subjects : []).map(
          each => {
            try {
              if (request.unasked && !resources.has(each))
                throw new Error(CHECK_NO_DATA_MESSAGE);

              return read(each);
            } catch (e) {
              return { subject: each, error: e.message };
            }
          },
        );

      case 'query':
        return query(request);

      case 'search':
        return search(request);

      case 'create': {
        const added = newSubject();
        create(added, request);

        return read(added);
      }

      case 'save':
        change(subject, request.propVals, request.remove);

        return { subject };

      case 'destroy':
        destroy(subject);

        return { subject };

      case 'uploadFile':
        wrote = true;

        return upload(request.file);

      case 'readFile':
        return readFile(subject);

      case 'apply':
        return apply(request.intents);

      case 'undo':
        return undo();

      case 'subscribe':
        watched.add(subject);

        return true;

      case 'unsubscribe':
        watched.delete(subject);

        return true;

      // Shown to nobody. Yes to a question, as nothing real can be deleted.
      case 'confirm':
      case 'toast':
      case 'share':
      case 'resourceMenu':
      case 'openResource':
      case 'openExternal':
        return true;

      // Dismissed: there is nothing to choose from.
      case 'menu':
      case 'pickResource':
      case 'pickFile':
        return null;

      case 'form':
        return form(request);

      case 'download':
        return undefined;

      case 'proxyConnections':
        return [];

      default:
        return refuse();
    }
  }

  return {
    answer(request) {
      try {
        return { id: request.id, result: handle(request) };
      } catch (e) {
        return { id: request.id, error: e.message };
      }
    },
    /** It shows `table` with `store.ui.list`, which has buttons for these. */
    listed({ table, add: adds }) {
      for (const what of [...(adds ? ['add'] : []), 'change', 'delete'])
        sees(table, what);
    },
    /**
     * Whether an answer so far may differ from what the app gets for real,
     * so that an error after it need not be the app's fault.
     */
    limited: () => limited,
    /** Names of the tables whose made-up rows the app was given. */
    madeUp: () => [...madeUp].map(table => read(table).title),
    /** Names of the tables of which it wrote a row that the person is asked
     *  about first. */
    asksFor: () => [...asksFor].map(table => read(table).title),
    /** The same tables, by subject. */
    changes: () => [...asksFor],
    /** Whether it looked for its own rows: an app that shows them may not
     *  open once there are some. */
    usesOwn: () => usesOwn && own.length > 0,
    /** Whether it uses its own table and never asked to write anything. */
    savedNothing: () => usesOwn && !wrote,
    /** What the app was seen doing with the rows of each of its own tables, or
     *  has the buttons of `store.ui.list` for. */
    seen: () =>
      [
        ...new Set(
          [data, ...Object.values(data?.tables ?? {})].map(each => each?.table),
        ),
      ]
        .filter(table => resources.get(table)?.[`${PROPERTIES}classtype`])
        .map(table => ({
          table: read(table).title,
          did: [...(seen.get(table) ?? [])],
        })),
    /** Names of the tables with rows that still link to one that is gone. */
    linksToGone: () => [
      ...new Set(
        [...resources.values()]
          .filter(props =>
            Object.entries(props).some(
              ([property, value]) =>
                property !== PARENT &&
                [value].flat().some(each => removed.has(each)),
            ),
          )
          .map(props => props[PARENT])
          .filter(table => resources.has(table))
          .map(table => read(table).title),
      ),
    ],
    /** What the app made or changed, and did not delete: values by subject. */
    made: () =>
      Object.fromEntries(
        [...resources].filter(
          ([subject]) => subject.startsWith(MADE) || changedRows.has(subject),
        ),
      ),
  };
}

/** What has no value goes last, whichever way the rest is sorted. */
function order(a, b, descending) {
  if (a === b) return 0;
  if (a === undefined) return 1;
  if (b === undefined) return -1;

  return (a < b ? -1 : 1) * (descending ? -1 : 1);
}
