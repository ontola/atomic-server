import {
  canonicalizeScheme,
  CollectionBuilder,
  commits,
  core,
  dataBrowser,
  preferencesSchema,
  taskSchema,
  type Resource,
  type Store,
} from '@tomic/react';
import { buildTableFromSpec } from '@tomic/table-page/TablePage/createTableFromSpec';
import {
  ONBOARDING_BOARD_ID,
  WELCOME_TASKS_ID,
} from '@tomic/table-page/TablePage/newTask';
import { TABLE_TEMPLATES } from '@tomic/table-page/TablePage/tableTemplates';
import type { OnboardingStepId } from '../../hooks/useOnboardingProgress';
import { setDone } from './done';
import { isAssignedTo } from './myTasks';

export type OnboardingTaskId = OnboardingStepId | 'timer' | 'finish';
export interface OnboardingBoard {
  table: string;
  rows: Partial<Record<OnboardingTaskId, string>>;
}

export interface OnboardingTask {
  id: OnboardingTaskId;
  title: string;
  description: string;
  done?: boolean;
}

export { ONBOARDING_BOARD_ID };
const ROW = `${ONBOARDING_BOARD_ID}:`;
const { parent, read, write, localId, name } = core.properties;
const { body, assignees, status, completedAt } = taskSchema.properties;
const same = (value: unknown, subject: string) =>
  typeof value === 'string' &&
  canonicalizeScheme(value) === canonicalizeScheme(subject);

export function onboardingTaskId(key: unknown): OnboardingTaskId | undefined {
  if (typeof key === 'string' && key.startsWith(ROW))
    return key.slice(ROW.length) as OnboardingTaskId;
}

function isPrivate(resource: Resource, agent: string) {
  return (
    !resource.error &&
    [read, write, 'https://atomicdata.dev/properties/append'].every(property =>
      resource.getSubjects(property).every(who => same(who, agent)),
    )
  );
}

function requireAgent(store: Store, agent: string) {
  if (!same(store.getAgent()?.subject, agent))
    throw new Error('The active account changed.');
}

export interface WelcomeTable {
  drive: string;
  table: string;
  document: string;
}

function isUnsharedDrive(drive: Resource, agent: string) {
  return (
    isPrivate(drive, agent) &&
    !drive.get(parent) &&
    same(drive.getSubjects(write)[0], agent)
  );
}

async function privateDrive(store: Store, agent: string) {
  const drive = await store.getResource(await store.privateDriveSubject());
  if (
    !isPrivate(drive, agent) ||
    drive.get(parent) ||
    !(await drive.canWrite(agent))[0] ||
    !same(store.getAgent()?.subject, agent)
  )
    throw new Error('Getting started needs your unshared personal drive.');

  return drive;
}

/** Read the real, remaining rows. Renames and language changes keep their
 * identities. A deleted or moved row is never filled back in on sync. */
export async function findOnboardingBoard(
  store: Store,
  agent: string,
): Promise<OnboardingBoard | undefined> {
  const home = await privateDrive(store, agent);
  let drive = home.subject;
  let table = await store.findByLocalId(drive, drive, ONBOARDING_BOARD_ID);
  const welcome = home.get(preferencesSchema.properties.welcomeDrive);

  if (!table && typeof welcome === 'string') {
    drive = welcome;
    const workspace = await store.getResource(welcome);
    if (!isUnsharedDrive(workspace, agent))
      throw new Error('The welcome drive is no longer private.');
    table = await store.findByLocalId(drive, drive, WELCOME_TASKS_ID);
  }

  if (!table) return;
  if (!table.hasClasses(dataBrowser.classes.table) || !isPrivate(table, agent))
    throw new Error('The getting started board is no longer private.');

  const rows: OnboardingBoard['rows'] = {};
  const children = new CollectionBuilder(store)
    .setDrive(drive)
    .setProperty(parent)
    .setValue(table.subject)
    .setPageSize(50)
    .build();

  for await (const subject of children) {
    const row = await store.getResource(subject);
    const id = onboardingTaskId(row.get(localId));
    if (id && isPrivate(row, agent)) rows[id] = subject;
  }

  return { table: table.subject, rows };
}

const installing = new WeakMap<
  Store,
  { agent: string; result: Promise<OnboardingBoard> }
>();

/** Call only on opt-in or for a new account. No other code path seeds rows. */
export async function installOnboardingBoard(
  store: Store,
  agent: string,
  title: string,
  steps: readonly OnboardingTask[],
  welcome?: WelcomeTable,
): Promise<OnboardingBoard> {
  requireAgent(store, agent);
  const pending = installing.get(store);

  if (pending) {
    requireAgent(store, pending.agent);

    return pending.result;
  }

  const install = createBoard(store, agent, title, steps, welcome);
  installing.set(store, { agent, result: install });

  try {
    return await install;
  } finally {
    installing.delete(store);
  }
}

async function createBoard(
  store: Store,
  agent: string,
  title: string,
  steps: readonly OnboardingTask[],
  welcome?: WelcomeTable,
) {
  const existing = await findOnboardingBoard(store, agent);
  if (existing) return existing;
  const home = await privateDrive(store, agent);
  const target = welcome ? await store.getResource(welcome.drive) : home;
  if (
    welcome &&
    (!isUnsharedDrive(target, agent) ||
      !same(home.get(preferencesSchema.properties.welcomeDrive), welcome.drive))
  )
    throw new Error('The welcome drive is no longer private.');
  const drive = target.subject;
  const tableSubject =
    welcome?.table ?? (await createPrivateBoard(store, drive, title));
  const table = await store.getResource(tableSubject);
  if (!isPrivate(table, agent) || !same(table.get(parent), drive))
    throw new Error('The getting started board is no longer private.');
  const classSubject = table.get(core.properties.classtype);
  if (typeof classSubject !== 'string')
    throw new Error('The task table is missing its row class.');

  const checkTarget = () => {
    requireAgent(store, agent);
    if (
      (welcome && !isUnsharedDrive(target, agent)) ||
      !isPrivate(table, agent)
    )
      throw new Error('The getting started board is no longer private.');
  };

  const rows: OnboardingBoard['rows'] = {};

  for (const step of steps) {
    const key = ROW + step.id;
    const saved = await store.findByLocalId(drive, tableSubject, key);
    checkTarget();

    if (saved) {
      if (isPrivate(saved, agent)) rows[step.id] = saved.subject;
      continue;
    }

    const row = await store.newResource({
      parent: tableSubject,
      isA: classSubject,
      propVals: {
        [localId]: key,
        [name]: step.title,
        [body]: step.description,
        ...(step.id === 'edit' && welcome
          ? { [dataBrowser.properties.about]: welcome.document }
          : {}),
        [assignees]: [agent],
        [status]: [taskSchema.tags.Todo],
        [commits.properties.createdAt]: Date.now(),
      },
    });
    checkTarget();
    await row.save();
    rows[step.id] = row.subject;
  }

  // Publish the stable lookup key last. A retry of an interrupted install
  // resumes the table template and skips rows already saved.
  checkTarget();
  await table.set(localId, welcome ? WELCOME_TASKS_ID : ONBOARDING_BOARD_ID);
  await table.save();
  const board = { table: tableSubject, rows };
  await syncOnboardingBoard(store, agent, board, steps);

  return board;
}

async function createPrivateBoard(store: Store, drive: string, title: string) {
  const template = TABLE_TEMPLATES.find(t => t.id === 'project-tasks');
  if (!template?.spec)
    throw new Error('The project tasks template is missing.');
  // Keep the template's default Kanban and canonical Todo → Doing → Done
  // roles. Mapping task/v1/status again is invalid (see taskWorkflowOf).
  const { tableSubject } = await buildTableFromSpec(
    store,
    {
      name: title,
      rowName: template.rowName,
      views: template.spec.views?.filter(view => view.kind === 'kanban'),
      columns: template.spec.columns.filter(column => column.propertySubject),
    },
    {
      parent: drive,
      driveSubject: drive,
      installationKey: ONBOARDING_BOARD_ID,
      addToOntology: async () => {},
    },
  );

  return tableSubject;
}

/** The caller reports the timer step on pause. The last checkbox is always
 * manual. Never undo manual completion or touch unrelated assignments. */
export async function syncOnboardingBoard(
  store: Store,
  agent: string,
  board: OnboardingBoard,
  steps: readonly Pick<OnboardingTask, 'id' | 'done'>[],
): Promise<void> {
  const home = await privateDrive(store, agent);
  const table = await store.getResource(board.table);
  const welcome = home.get(preferencesSchema.properties.welcomeDrive);
  const inWelcome = table.get(localId) === WELCOME_TASKS_ID;
  const drive =
    inWelcome && typeof welcome === 'string'
      ? await store.getResource(welcome)
      : home;
  if (
    !isPrivate(table, agent) ||
    !same(table.get(parent), drive.subject) ||
    (inWelcome
      ? drive === home || !isUnsharedDrive(drive, agent)
      : table.get(localId) !== ONBOARDING_BOARD_ID)
  )
    return;

  for (const { id, done } of steps) {
    const subject = board.rows[id];
    if (!done || id === 'finish' || !subject) continue;
    const row = await store.getResource(subject);
    if (
      isPrivate(row, agent) &&
      (!inWelcome || isUnsharedDrive(drive, agent)) &&
      same(row.get(parent), board.table) &&
      row.get(localId) === ROW + id &&
      isAssignedTo(row.get(assignees), agent) &&
      row.get(completedAt) === undefined &&
      same(store.getAgent()?.subject, agent)
    )
      await setDone(row, true, store);
  }
}
