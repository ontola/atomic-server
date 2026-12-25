// @vitest-environment jsdom
import { dataBrowser, taskSchema } from '@tomic/react';
import { useRealFormulaEngine } from '@tomic/table-page/TablePage/formulaEngine.testing';
import { beforeAll, describe, expect, it, vi } from 'vitest';
import { blockValue, buildOnDatabase } from './buildStarter.testing';
import { teamStarter } from './team';

vi.mock('loro-crdt/web', () => import('loro-crdt/nodejs'));

let made: Awaited<ReturnType<typeof buildOnDatabase>>;

beforeAll(async () => {
  await useRealFormulaEngine();
  made = await buildOnDatabase(teamStarter());
}, 60_000);

describe('the Team starter', () => {
  it('is made without a warning, with a chat room and a meeting', async () => {
    const { store, subjects, warnings } = made;
    expect(warnings).toEqual([]);
    const classes = async (key: string) =>
      (await store.getResource(subjects[key])).getClasses();
    expect(await classes('chat')).toContain(dataBrowser.classes.chatroom);
    expect(await classes('weekly')).toContain(dataBrowser.classes.meeting);
    expect(await classes('handbook')).toContain(dataBrowser.classes.documentV2);
  });

  it('assigns tasks the way My tasks reads them', async () => {
    const { store, tables } = made;
    const task = await store.getResource(tables.tasks.rowSubjects[1]);
    expect(task.get(taskSchema.properties.assignees)).toEqual([
      store.getAgent()!.subject,
    ]);
    expect(task.get(taskSchema.properties.dueDate)).toBeTruthy();
  });

  it('shows a value in every block', async () => {
    const { store, subjects, tables } = made;
    const block = (title: string) =>
      blockValue(store, subjects.overview, title);
    const { Todo, Doing, Blocked, Done } = tables.tasks.tags.Status;

    expect(await block('Assigned to me')).toBe(2);
    expect(await block('Blocked')).toBe(1);
    expect(await block('Tasks per status')).toEqual({
      [Todo]: 2,
      [Doing]: 1,
      [Blocked]: 1,
      [Done]: 1,
    });
    expect(await block('Estimated hours per status')).toEqual({
      [Todo]: 4,
      [Doing]: 5,
      [Blocked]: 0.5,
      [Done]: 2,
    });
  });
});
