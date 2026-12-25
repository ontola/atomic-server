// @wc-ignore-file
import {
  optionOverrideOf,
  readOptionOverrides,
} from '@tomic/resource-ui/components/Tag/optionOverrides';
import { termLabel } from '@tomic/resource-ui/helpers/termLabel';
import {
  canonicalizeScheme,
  commits,
  core,
  dataBrowser,
  Datatype,
  getEffectiveConstraint,
  type AtomicValue,
  type JSONValue,
  type Resource,
  type Store,
} from '@tomic/lib';
import type {
  CollectionViewHost,
  FramePoint,
} from '@tomic/resource-ui/collectionView';
import { optionSubjects } from '@tomic/resource-ui/helpers/withConstraint';
import { colorForAgent } from '@tomic/resource-ui/components/Presence/AgentAvatar';

const immutable = new Set<string>(
  [
    core.properties.parent,
    core.properties.isA,
    core.properties.read,
    core.properties.write,
    commits.properties.createdAt,
  ].map(canonicalizeScheme),
);

function allowedProperties(context: CollectionViewHost): Set<string> {
  return new Set([
    ...context.properties.map(property => property.subject),
    core.properties.name,
    dataBrowser.properties.sortOrder,
  ]);
}

function belongsTo(context: CollectionViewHost, row: Resource): boolean {
  return (
    !row.error &&
    row.subject !== context.table.subject &&
    row.get(core.properties.parent) === context.table.subject &&
    row.hasClasses(context.tableClass.subject)
  );
}

async function canWrite(store: Store, resource: Resource): Promise<boolean> {
  const agent = store.getAgent();
  if (!agent) return false;
  const [allowed] = await resource.canWrite(agent.subject);

  return allowed && store.getAgent() === agent;
}

function readPatch(
  context: CollectionViewHost,
  value: unknown,
): Record<string, JSONValue | null> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error('Expected a map of row properties.');
  }

  const allowed = allowedProperties(context);
  const props: Record<string, JSONValue | null> = {};

  for (const [property, input] of Object.entries(value)) {
    if (!allowed.has(property) || immutable.has(canonicalizeScheme(property))) {
      throw new Error('Property is outside this collection view.');
    }

    props[property] = input as JSONValue | null;
  }

  return props;
}

function isReferenceDatatype(datatype: string): boolean {
  return (
    datatype === Datatype.RESOURCEARRAY || datatype === Datatype.ATOMIC_URL
  );
}

/** The subjects a reference value points at; nested resources have none. */
function subjectsIn(value: unknown): string[] {
  const values = Array.isArray(value) ? value : [value];

  return values.filter(
    (entry): entry is string => typeof entry === 'string' && entry !== '',
  );
}

function optionsFor(
  store: Store,
  context: CollectionViewHost,
  property: string,
) {
  return optionSubjects(
    getEffectiveConstraint(store, [context.tableClass.subject], property),
  );
}

export async function collectionRequest(
  store: Store,
  context: CollectionViewHost,
  args: Record<string, unknown>,
  active: () => boolean,
  locale?: string,
  framePoint?: (x: number, y: number) => FramePoint | undefined,
): Promise<unknown> {
  const action = args.action;

  if (action === 'sort') {
    const property = args.property;
    if (
      !active() ||
      !context.sorting ||
      typeof property !== 'string' ||
      !context.columns.some(column => column.subject === property)
    )
      throw new Error('This column is unavailable for sorting.');

    return context.sorting.set(property);
  }

  if (action === 'timerGrid') {
    if (
      !context.timerGrid ||
      !isRecord(args.params) ||
      typeof args.command !== 'string'
    ) {
      throw new Error('No grid is available for this view.');
    }

    const point =
      args.command === 'columnMenu' &&
      hasUserActivation() &&
      typeof args.params.x === 'number' &&
      typeof args.params.y === 'number'
        ? framePoint?.(args.params.x, args.params.y)
        : undefined;
    if (!active()) return;

    if (args.command === 'columnMenu' && point) {
      return context.timerGrid.request(args.command, args.params, point);
    }

    if (
      !context.canWrite ||
      !(await canWrite(store, context.table)) ||
      !active()
    ) {
      throw new Error('This view cannot change the grid.');
    }

    if (args.command === 'rowAction') {
      const { key, subject } = args.params;

      if (
        typeof key !== 'string' ||
        typeof subject !== 'string' ||
        !(await context.collection.getAllMembers()).includes(subject)
      ) {
        throw new Error('This row is outside the active collection.');
      }

      const row = await store.getResource(subject);

      if (
        !(await canWrite(store, row)) ||
        !active() ||
        !belongsTo(context, row)
      ) {
        throw new Error('This row is read-only.');
      }

      return context.timerGrid.rowAction(key, row);
    }

    if (args.command !== 'resize' && context.view) {
      const view = await store.getResource(context.view);

      if (
        view.error ||
        view.get(core.properties.parent) !== context.table.subject ||
        !(await canWrite(store, view)) ||
        !active()
      ) {
        throw new Error('This view is read-only.');
      }
    }

    return context.timerGrid.request(args.command, args.params);
  }

  if (action === 'dashboard') {
    if (
      !active() ||
      !context.dashboard ||
      typeof args.command !== 'string' ||
      !isRecord(args.params)
    )
      throw new Error('No dashboard is available for this view.');

    return context.dashboard.request(args.command, args.params, active);
  }

  if (action === 'setConfig' || action === 'timer') {
    if (
      !context.timer ||
      !context.canWrite ||
      !(await canWrite(store, context.table)) ||
      !active()
    ) {
      throw new Error('This view cannot change the timer.');
    }

    if (action === 'setConfig') {
      if (
        !isRecord(args.config) ||
        typeof args.config.exclusive !== 'boolean'
      ) {
        throw new Error('Expected the exclusive timer preference.');
      }

      return context.timer.setExclusive(args.config.exclusive);
    }

    return runTimerAction(store, context, context.timer, args.params, active);
  }

  if (action === 'snapshot') {
    const subjects = context.dashboard
      ? []
      : await context.collection.getAllMembers();
    const allowed = allowedProperties(context);
    allowed.add(commits.properties.createdAt);
    const writable = context.canWrite && (await canWrite(store, context.table));
    const rows: {
      subject: string;
      title: string;
      props: Record<string, AtomicValue>;
      canWrite: boolean;
      computed?: Record<string, string>;
    }[] = [];

    // Keep the host responsive for table views over large collections.
    for (let offset = 0; offset < subjects.length; offset += 50) {
      if (!active()) return;
      const batch = await Promise.all(
        subjects.slice(offset, offset + 50).map(async subject => {
          const row = await store.getResource(subject);
          if (!belongsTo(context, row)) return;

          return {
            subject,
            title: row.title,
            props: Object.fromEntries(
              Object.entries(row.getPropVals()).filter(([property]) =>
                allowed.has(property),
              ),
            ),
            canWrite: writable && (await canWrite(store, row)),
            computed: context.timerGrid?.computed(row),
          };
        }),
      );
      rows.push(...batch.filter(row => row !== undefined));
    }

    const bound = [...new Set(Object.values(context.bindings))];

    const overrides = readOptionOverrides(context.tableClass);

    const describe = async (subject: string) => {
      const tag = await store.getResource(subject);
      const override = optionOverrideOf(overrides, subject);

      return {
        subject,
        title: override?.name ?? (tag.error ? '' : tag.title),
        color:
          override?.color ??
          (tag.error ? undefined : tag.get(dataBrowser.properties.color)),
      };
    };

    // A bound property lists every option it allows (a board's lanes).
    const boundOptions = await Promise.all(
      bound.map(async property => [
        property,
        await Promise.all(optionsFor(store, context, property).map(describe)),
      ]),
    );

    // Any other shown column that points at resources lists the ones its rows
    // point at, so a view can show their names. Views label a value from
    // `options` and fall back to the raw subject, which for an Assignees
    // column was `atomic:agent:…` where the row's own page says "Dev User".
    const referenced = await Promise.all(
      context.columns
        .filter(
          ({ subject, datatype }) =>
            !bound.includes(subject) && isReferenceDatatype(datatype),
        )
        .map(async ({ subject: property }) => {
          const targets = [
            ...new Set(rows.flatMap(row => subjectsIn(row.props[property]))),
          ];
          const described = await Promise.all(targets.map(describe));

          return [
            property,
            described.filter(option => option.title !== ''),
          ] as const;
        }),
    );
    const options = Object.fromEntries([
      ...referenced.filter(([, values]) => values.length > 0),
      ...boundOptions,
    ]);
    const titles = new Map(
      await Promise.all(
        context.properties.map(async ({ subject }) => {
          const property = await store.getResource(subject);
          const name = property.error
            ? undefined
            : property.get(core.properties.name);

          return [
            subject,
            termLabel(subject, typeof name === 'string' ? name : undefined),
          ] as const;
        }),
      ),
    );

    const presence = context.presence
      ? Object.fromEntries(
          rows.flatMap(({ subject }) => {
            const entries = context.presence?.rows.get(subject);
            if (!entries?.length) return [];

            return [
              [
                subject,
                entries.map(({ agent, dragging }) => ({
                  title: store.resources.get(agent)?.get(core.properties.name),
                  color: colorForAgent(agent),
                  dragging,
                })),
              ],
            ];
          }),
        )
      : undefined;

    return {
      locale,
      table: context.table.subject,
      classSubject: context.tableClass.subject,
      classTitle: context.tableClass.title,
      view: context.view,
      bindings: context.bindings,
      canWrite: writable,
      properties: context.properties.map(
        ({ subject, shortname, datatype }) => ({
          subject,
          shortname,
          // The name someone gave the column, as the table's heading shows it.
          title: titles.get(subject),
          datatype,
        }),
      ),
      columns: context.columns.map(property => property.subject),
      sorting: context.sorting && {
        property: context.sorting.property,
        descending: context.sorting.descending,
      },
      options,
      defaults: context.table.get(dataBrowser.properties.tableRowDefaults),
      presence,
      config: {
        exclusive: context.timer?.exclusive,
        timerGrid: context.timerGrid?.snapshot,
        dashboard: context.dashboard?.snapshot,
      },
      rows,
    };
  }

  if (action === 'create' || action === 'setDefault') {
    if (
      !context.canWrite ||
      !(await canWrite(store, context.table)) ||
      !active()
    ) {
      throw new Error('This table is read-only.');
    }

    if (action === 'create') {
      const row = await context.createRow(readPatch(context, args.props));

      return { subject: row.subject };
    }

    const { property, value } = args;

    if (
      typeof property !== 'string' ||
      !Object.values(context.bindings).includes(property) ||
      (value !== null &&
        (!Array.isArray(value) ||
          value.length !== 1 ||
          !optionsFor(store, context, property).includes(value[0])))
    ) {
      throw new Error('This view cannot set that default.');
    }

    await context.setDefault(property, value === null ? undefined : value);

    return;
  }

  if (action === 'setPresence' && args.subject === null) {
    if (active()) context.presence?.setActiveCard(undefined);

    return;
  }

  if (
    action !== 'patch' &&
    action !== 'open' &&
    action !== 'navigate' &&
    action !== 'menu' &&
    action !== 'setPresence'
  ) {
    throw new Error('Unknown collection operation.');
  }

  const subject = args.subject;
  // Read the point now: the frame may move while the row is checked. A menu
  // opens only right after the person did something (in the frame counts:
  // activation reaches the host), never on a frame's own timer.
  const menuPoint =
    action === 'menu' &&
    hasUserActivation() &&
    typeof args.x === 'number' &&
    typeof args.y === 'number'
      ? framePoint?.(args.x, args.y)
      : undefined;

  if (
    typeof subject !== 'string' ||
    !(await context.collection.getAllMembers()).includes(subject)
  ) {
    throw new Error('This row is outside the active collection.');
  }

  const row = await store.getResource(subject);

  if (!active() || !belongsTo(context, row)) {
    throw new Error('This row is outside the active table.');
  }

  if (action === 'open') return context.openRow(subject);

  if (action === 'menu') {
    if (menuPoint) context.openMenu?.(subject, menuPoint);

    return;
  }

  if (action === 'navigate') return context.navigate(subject);

  if (action === 'setPresence') {
    const dragging = args.dragging === true;

    if (dragging && (!context.canWrite || !(await canWrite(store, row)))) {
      throw new Error('This row is read-only.');
    }

    if (active()) context.presence?.setActiveCard(subject, dragging);

    return;
  }

  const props = readPatch(context, args.props);

  if (
    !context.canWrite ||
    !(await canWrite(store, row)) ||
    !active() ||
    !belongsTo(context, row)
  ) {
    throw new Error('This row is read-only.');
  }

  for (const [property, value] of Object.entries(props)) {
    if (value === null) row.remove(property);
    else await row.set(property, value);
  }

  await row.save();
}

/**
 * Whether the person interacted a moment ago (transient user activation). A
 * click or key in the sandboxed frame activates the host too. A browser
 * without the API is trusted.
 */
function hasUserActivation(): boolean {
  const activation = globalThis.navigator?.userActivation;

  return activation === undefined || activation.isActive;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

const timerQueues = new WeakMap<Store, Map<string, Promise<unknown>>>();

function runTimerAction(
  store: Store,
  context: CollectionViewHost,
  timer: NonNullable<CollectionViewHost['timer']>,
  params: unknown,
  active: () => boolean,
): Promise<unknown> {
  let queues = timerQueues.get(store);

  if (!queues) {
    queues = new Map();
    timerQueues.set(store, queues);
  }

  const table = context.table.subject;
  const previous = queues.get(table);
  // A second frame in this client must see the timestamps written by the first.
  const next = (previous ?? Promise.resolve())
    .catch(() => undefined)
    .then(() => updateTimer(store, context, timer, params, active));
  queues.set(table, next);

  const clear = () => {
    if (queues.get(table) === next) queues.delete(table);
  };

  void next.then(clear, clear);

  return next;
}

async function updateTimer(
  store: Store,
  context: CollectionViewHost,
  timer: NonNullable<CollectionViewHost['timer']>,
  params: unknown,
  active: () => boolean,
) {
  const { start, end } = context.bindings;

  if (!start || !end || start === end || !isRecord(params) || !active()) {
    throw new Error('Invalid timer action.');
  }

  const { action, subject, name } = params;

  if (
    action !== 'create' &&
    action !== 'start' &&
    action !== 'stop' &&
    action !== 'resume'
  ) {
    throw new Error('Unknown timer action.');
  }

  let row: Resource | undefined;

  if (action !== 'create') {
    if (
      typeof subject !== 'string' ||
      !(await context.collection.getAllMembers()).includes(subject)
    ) {
      throw new Error('This timer entry is outside the active collection.');
    }

    row = await store.getResource(subject);
    if (!belongsTo(context, row))
      throw new Error('This entry is outside the active table.');

    if (action !== 'resume' && !(await canWrite(store, row))) {
      throw new Error('This timer entry is read-only.');
    }

    const began = typeof row.get(start) === 'number';
    const ended = typeof row.get(end) === 'number';

    if (
      (action === 'start' && began) ||
      (action === 'stop' && (!began || ended)) ||
      (action === 'resume' && (!began || !ended))
    ) {
      throw new Error('The timer entry has changed.');
    }
  }

  if (!active()) throw new Error('This view is no longer active.');
  const stamp = Date.now();

  if (action === 'stop' && row) {
    await row.set(end, stamp);

    return row.save().then(() => undefined);
  }

  if (timer.exclusive) {
    const running: Resource[] = [];

    for (const candidate of await timer.members()) {
      if (candidate === subject) continue;
      const entry = await store.getResource(candidate);
      if (
        !belongsTo(context, entry) ||
        typeof entry.get(start) !== 'number' ||
        typeof entry.get(end) === 'number'
      )
        continue;

      if (!(await canWrite(store, entry))) {
        throw new Error('A running entry is read-only.');
      }

      running.push(entry);
    }

    if (!active()) throw new Error('This view is no longer active.');

    for (const entry of running) {
      await entry.set(end, stamp);
      await entry.save();
    }
  }

  if (action === 'start' && row) {
    await row.set(start, stamp);
    row.remove(end);
    await row.save();

    return;
  }

  const copied: Record<string, JSONValue> = {};

  if (row) {
    const allowed = allowedProperties(context);

    for (const [property, value] of Object.entries(row.getPropVals())) {
      if (
        allowed.has(property) &&
        !immutable.has(canonicalizeScheme(property)) &&
        !(value instanceof Uint8Array)
      )
        copied[property] = value;
    }
  }

  const title =
    typeof name === 'string' && action === 'create' ? name.trim() : row?.title;
  const created = await context.createRow({
    ...copied,
    [core.properties.name]: title || 'Untitled entry',
    [start]: stamp,
    [end]: null,
  });

  return { subject: created.subject };
}
