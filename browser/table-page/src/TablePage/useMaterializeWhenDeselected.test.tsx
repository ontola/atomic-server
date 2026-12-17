// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, renderHook } from '@testing-library/react';
import { Agent, Resource, Store, core } from '@tomic/lib';
import { CursorMode } from '@tomic/table';
import { useMaterializeWhenDeselected } from './useMaterializeWhenDeselected.js';

const editor = vi.hoisted(() => ({
  selectedRow: 0 as number | undefined,
  cursorMode: 0,
}));
const current = vi.hoisted(() => ({ store: undefined as unknown }));

vi.mock('@tomic/table', async importOriginal => ({
  ...(await importOriginal<typeof import('@tomic/table')>()),
  useTableEditorContext: () => editor,
}));
vi.mock('@tomic/react', async importOriginal => ({
  ...(await importOriginal<typeof import('@tomic/react')>()),
  useStore: () => current.store,
}));

vi.mock('loro-crdt/web', () => import('loro-crdt/nodejs'));

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

const STATUS = 'https://example.com/properties/status';
const wait = () => new Promise(resolve => setTimeout(resolve, 100));

/** A draft row (how TableResource mints one) of a class that requires `STATUS`. */
async function draftOfClassRequiringStatus() {
  const store = new Store({ serverUrl: 'https://example.com', connect: false });
  store.setAgent(await Agent.generateNonExtractable());
  current.store = store;

  const tableClass = await store.newResource({
    isA: core.classes.class,
    noParent: true,
    propVals: {
      [core.properties.shortname]: 'task',
      [core.properties.requires]: [core.properties.name, STATUS],
    },
  });
  const row = await store.newResource({
    parent: 'https://example.com',
    isA: tableClass.subject,
    deferGenesis: true,
  });
  const save = vi
    .spyOn(Resource.prototype, 'save')
    .mockResolvedValue('persisted');

  return { row, save };
}

/** The row is the selected one while editing; then the user moves off it. */
async function editThenLeave(row: Resource) {
  editor.selectedRow = 0;
  editor.cursorMode = CursorMode.Edit;
  const { rerender, unmount } = renderHook(() =>
    useMaterializeWhenDeselected(row, 0),
  );
  editor.selectedRow = 1;
  rerender();
  await wait();
  unmount();
  await wait();
}

describe('useMaterializeWhenDeselected (#2994)', () => {
  it('does not save a draft row while a required property is missing', async () => {
    const { row, save } = await draftOfClassRequiringStatus();
    await row.set(core.properties.name, 'Buy milk', false);

    await editThenLeave(row);

    expect(save).not.toHaveBeenCalled();
  });

  it('saves the draft row once every required property is filled in', async () => {
    const { row, save } = await draftOfClassRequiringStatus();
    await row.set(core.properties.name, 'Buy milk', false);
    await editThenLeave(row);
    await row.set(STATUS, 'todo', false);

    await editThenLeave(row);

    expect(save).toHaveBeenCalled();
  });
});
