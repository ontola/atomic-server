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

const PROPERTIES = 'https://atomicdata.dev/properties/';
const PARENT = `${PROPERTIES}parent`;
const IS_A = `${PROPERTIES}isA`;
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

const MAX_PREFERENCE = 16_384;

/** Why `value` cannot be a preference, or undefined when it can. Both hosts of
 *  an app say this. */
export function preferenceMistake(value) {
  const text = typeof value === 'string' ? value : JSON.stringify(value);
  if (text?.length <= MAX_PREFERENCE) return undefined;

  return `Invalid app preference value: it takes text, a number, true, false, a list or an object, of at most ${MAX_PREFERENCE} characters, and null to remove it. This was ${text ? `${text.length} characters` : typeof value}.`;
}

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
 * those, and goes away with the check.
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
  let writes = 0;
  let limited = false;

  if (!resources.has(app)) resources.set(app, {});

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

  /** The values of a write, each checked against its property. */
  function values(given = {}) {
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
            `Error validating ${definition?.[`${PROPERTIES}shortname`] ?? property} with value ${JSON.stringify(value)}: ${e.message}`,
        );
      }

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

  function create(subject, { parent = app, isA, propVals }) {
    // Known means: the app, something of it, or made by it just now.
    find(parent);
    put(subject, {
      ...values({ [IS_A]: [isA ?? []].flat(), ...propVals }),
      [PARENT]: parent,
      [CREATED_AT]: propVals?.[CREATED_AT] ?? Date.now(),
    });
  }

  function change(subject, propVals, remove = []) {
    const props = { ...find(subject), ...values(propVals) };
    for (const property of remove) delete props[property];
    put(subject, props);
  }

  function destroy(subject) {
    find(subject);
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
      create: ({ localId, parent, isA, set }) =>
        create(subjects[localId] ?? newSubject(), {
          parent: local(parent),
          isA: local(isA),
          propVals: all(set),
        }),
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
    const own = props[property];
    if (value === undefined) return own !== undefined;

    return [own].flat().some(each => String(each) === String(value));
  };

  /** Rows are only what the app made itself: a new app has none. */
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
    if (page === undefined) return found.slice(0, MAX_QUERY);

    return found.slice(
      page * (pageSize ?? 100),
      (page + 1) * (pageSize ?? 100),
    );
  }

  function search({ text }) {
    // Words are matched differently for real.
    limited = true;

    return [...resources]
      .filter(
        ([subject, props]) =>
          subject.startsWith(MADE) &&
          JSON.stringify(Object.values(props))
            .toLowerCase()
            .includes(String(text).toLowerCase()),
      )
      .map(([subject]) => subject);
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

    switch (op) {
      case 'app':
        return app;

      // Nobody: who is looking is not the app's to know yet.
      case 'context':
        return { subject: app, agent: 'atomic:agent:nobody' };

      case 'data':
        // Without a table to know about, no mistake after this is certainly
        // the app's.
        if (!data) limited = true;

        return data ?? { table: app };

      case 'environment':
        return { locale: 'en', placement: 'page' };

      case 'getPreferences':
        return { ...preferences };

      case 'setPreference':
        return setPreference(request);

      case 'get':
        return read(subject);

      case 'getMany':
        return (Array.isArray(request.subjects) ? request.subjects : []).map(
          each => {
            try {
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
      case 'form':
        return null;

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
    /**
     * Whether an answer so far may differ from what the app gets for real,
     * so that an error after it need not be the app's fault.
     */
    limited: () => limited,
    /** What the app made and did not delete: values by subject. */
    made: () =>
      Object.fromEntries(
        [...resources].filter(([subject]) => subject.startsWith(MADE)),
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
