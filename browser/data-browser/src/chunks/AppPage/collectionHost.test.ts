import { describe, expect, it, vi } from 'vitest';
import {
  commits,
  core,
  Datatype,
  type Property,
  type Resource,
  type Store,
} from '@tomic/lib';
import type { CollectionViewHost } from '@tomic/resource-ui/collectionView';

import { collectionRequest } from './collectionHost';

const project = 'urn:project';
const tableSubject = 'urn:table';
const rowClass = 'urn:class';
const active = () => true;

function fixture() {
  const agent = { subject: 'urn:writer' };

  const make = (subject: string, parent: string, writable = true) => {
    const props = {
      [core.properties.name]: subject,
      [core.properties.parent]: parent,
      [commits.properties.createdAt]: 23,
      'urn:private-field': 'hidden',
    };

    return {
      subject,
      title: subject,
      get: (property: keyof typeof props) => props[property],
      getPropVals: () => props,
      hasClasses: (candidate: string) => candidate === rowClass,
      canWrite: vi.fn(async () => [writable] as const),
      set: vi.fn(),
      remove: vi.fn(),
      save: vi.fn(),
    };
  };

  const mine = make('urn:mine', tableSubject);
  const readonly = make('urn:readonly', tableSubject, false);
  const filtered = make('urn:filtered', tableSubject);
  const other = make('urn:other', 'urn:other-table');
  const table = make(tableSubject, project);
  const resources = new Map(
    [mine, readonly, other, filtered, table].map(resource => [
      resource.subject,
      resource,
    ]),
  );
  const store = {
    getAgent: () => agent,
    getResource: (subject: string) => resources.get(subject),
  } as unknown as Store;
  const context = {
    table,
    tableClass: { subject: rowClass, title: 'Row', get: () => undefined },
    collection: {
      getAllMembers: async () => [
        mine.subject,
        readonly.subject,
        other.subject,
      ],
    },
    properties: [],
    columns: [],
    bindings: {},
    canWrite: true,
    openRow: vi.fn(),
    navigate: vi.fn(),
    createRow: vi.fn(async () => mine as unknown as Resource),
  } as unknown as CollectionViewHost;

  return { store, context, resources, mine, readonly, filtered, other };
}

describe('scoped collection view host', () => {
  it('projects only schema values for rows in the filtered table', async () => {
    const { store, context, mine, readonly } = fixture();
    const snapshot = await collectionRequest(
      store,
      context,
      { action: 'snapshot' },
      active,
    );
    expect(snapshot).toMatchObject({
      rows: [
        {
          subject: mine.subject,
          canWrite: true,
          props: {
            [core.properties.name]: mine.subject,
            [commits.properties.createdAt]: 23,
          },
        },
        { subject: readonly.subject, canWrite: false },
      ],
    });
    expect(snapshot).not.toHaveProperty([
      'rows',
      0,
      'props',
      'urn:private-field',
    ]);
  });

  it('names the resources a shown reference column points at', async () => {
    const { store, context, resources, mine } = fixture();
    const assignees = 'urn:assignees';
    const agent = 'atomic:agent:abc';
    const gone = 'atomic:agent:gone';
    const property: Property = {
      subject: assignees,
      shortname: 'assignees',
      datatype: Datatype.RESOURCEARRAY,
      description: '',
    };
    context.properties = [property];
    context.columns = [property];
    (mine.getPropVals() as Record<string, unknown>)[assignees] = [agent, gone];
    resources.set(assignees, {
      subject: assignees,
      title: 'Assignees',
      get: (prop: string) =>
        prop === core.properties.name ? 'Assignees' : undefined,
    } as never);
    resources.set(agent, {
      subject: agent,
      title: 'Dev User',
      get: () => undefined,
    } as never);
    resources.set(gone, {
      subject: gone,
      error: new Error('Not found'),
      get: () => undefined,
    } as never);

    const snapshot = await collectionRequest(
      store,
      context,
      { action: 'snapshot' },
      active,
    );

    // Views label values from `options` and otherwise print the subject.
    expect(snapshot).toMatchObject({
      properties: [{ subject: assignees, title: 'Assignees' }],
      options: { [assignees]: [{ subject: agent, title: 'Dev User' }] },
      rows: [{ props: { [assignees]: [agent, gone] } }, {}],
    });
    expect(
      (snapshot as { options: Record<string, unknown[]> }).options[assignees],
    ).toHaveLength(1);
  });

  it('rejects filtered, foreign and read-only writes', async () => {
    const { store, context, mine, readonly, filtered, other } = fixture();
    const patch = (subject: string) =>
      collectionRequest(
        store,
        context,
        {
          action: 'patch',
          subject,
          props: { [core.properties.name]: 'Changed' },
        },
        active,
      );

    await expect(patch(filtered.subject)).rejects.toThrow(
      'outside the active collection',
    );
    await expect(patch(other.subject)).rejects.toThrow(
      'outside the active table',
    );
    await expect(patch(readonly.subject)).rejects.toThrow('read-only');
    await patch(mine.subject);

    expect(mine.set).toHaveBeenCalledWith(core.properties.name, 'Changed');
    expect(mine.save).toHaveBeenCalledTimes(1);
    expect(readonly.save).not.toHaveBeenCalled();
    expect(other.save).not.toHaveBeenCalled();
    expect(filtered.save).not.toHaveBeenCalled();
  });

  it('limits Timer grid row actions to writable rows in the active table', async () => {
    const { store, context, mine, readonly, other, filtered } = fixture();
    const rowAction = vi.fn();
    context.timerGrid = {
      snapshot: {},
      computed: () => ({}),
      rowAction,
      request: vi.fn(),
    };
    const run = (subject: string) =>
      collectionRequest(
        store,
        context,
        {
          action: 'timerGrid',
          command: 'rowAction',
          params: { key: 'action:increment', subject },
        },
        active,
      );

    for (const resource of [readonly, other, filtered]) {
      await expect(run(resource.subject)).rejects.toThrow();
    }

    expect(rowAction).not.toHaveBeenCalled();

    await run(mine.subject);
    expect(rowAction).toHaveBeenCalledWith('action:increment', mine);
  });

  it('opens the resource menu for a row at the point in the host', async () => {
    const { store, context, mine, filtered, other } = fixture();
    const openMenu = vi.fn();
    context.openMenu = openMenu;
    const framePoint = (x: number, y: number) => ({ x: x + 100, y: y + 50 });
    const menu = (subject: string) =>
      collectionRequest(
        store,
        context,
        { action: 'menu', subject, x: 10, y: 20 },
        active,
        undefined,
        framePoint,
      );

    await expect(menu(filtered.subject)).rejects.toThrow(
      'outside the active collection',
    );
    await expect(menu(other.subject)).rejects.toThrow(
      'outside the active table',
    );
    expect(openMenu).not.toHaveBeenCalled();

    await menu(mine.subject);
    expect(openMenu).toHaveBeenCalledWith(mine.subject, { x: 110, y: 70 });
  });

  it('opens no menu without a recent user interaction', async () => {
    const { store, context, mine } = fixture();
    const openMenu = vi.fn();
    context.openMenu = openMenu;
    const menu = () =>
      collectionRequest(
        store,
        context,
        { action: 'menu', subject: mine.subject, x: 10, y: 20 },
        active,
        undefined,
        (x, y) => ({ x, y }),
      );
    const activation = { isActive: false };
    vi.stubGlobal('navigator', { ...navigator, userActivation: activation });

    try {
      await menu();
      expect(openMenu).not.toHaveBeenCalled();

      activation.isActive = true;
      await menu();
      expect(openMenu).toHaveBeenCalledWith(mine.subject, { x: 10, y: 20 });
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('cannot create rows with a frame-selected parent or write after frame disposal', async () => {
    const { store, context, mine } = fixture();
    await expect(
      collectionRequest(
        store,
        context,
        {
          action: 'create',
          props: { [core.properties.parent]: project },
        },
        active,
      ),
    ).rejects.toThrow('outside this collection');
    expect(context.createRow).not.toHaveBeenCalled();
    await expect(
      collectionRequest(
        store,
        context,
        {
          action: 'patch',
          subject: mine.subject,
          props: { [core.properties.name]: 'Changed' },
        },
        () => false,
      ),
    ).rejects.toThrow();
    expect(mine.save).not.toHaveBeenCalled();
  });
});
