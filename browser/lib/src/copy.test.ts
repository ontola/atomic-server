import { afterEach, describe, it, vi } from 'vitest';
import { core } from './index.js';
import { copyResource, NON_COPIED_PROPS } from './copy.js';
import { testStore } from './test-store.js';
import { taskSchema } from './task-schema.js';
import { changeRoutineGoal, recordRoutineAction } from './task-routines.js';

const BLOGPOST = 'https://atomicdata.dev/classes/BlogPost';
const DRIVE = 'https://atomicdata.dev/classes/Drive';
const DOCUMENT_V2 = 'https://atomicdata.dev/classes/DocumentV2';
const PUBLIC_AGENT = 'https://atomicdata.dev/agents/publicAgent';
const RELATED = 'https://example.com/related';

describe('copyResource', () => {
  it('copies content under a new genesis and never copies rights, parent or identity', async ({
    expect,
  }) => {
    const { store } = await testStore();
    const drive = await store.newResource({ isA: DRIVE, noParent: true });
    await drive.save();
    const other = await store.newResource({ isA: DRIVE, noParent: true });
    await other.save();

    const original = await store.newResource({
      parent: drive.subject,
      isA: BLOGPOST,
      propVals: {
        [core.properties.name]: 'Cheese',
        [core.properties.read]: [PUBLIC_AGENT],
        [core.properties.write]: [PUBLIC_AGENT],
        'https://atomicdata.dev/properties/append': [PUBLIC_AGENT],
      },
    });
    await original.save();

    const { copy } = await copyResource(store, original, {
      parent: other.subject,
    });

    expect(copy.subject).not.toBe(original.subject);
    expect(copy.get(core.properties.name)).toBe('Cheese');
    expect(copy.get(core.properties.parent)).toBe(other.subject);
    expect(copy.getClasses()).toEqual([BLOGPOST]);

    for (const prop of [
      core.properties.read,
      core.properties.write,
      'https://atomicdata.dev/properties/append',
    ]) {
      expect(NON_COPIED_PROPS.has(prop)).toBe(true);
      expect(copy.get(prop)).toBe(undefined);
    }
  });

  it('rewrites references through the subject map and honours exclude and extra propVals', async ({
    expect,
  }) => {
    const { store } = await testStore();
    const drive = await store.newResource({ isA: DRIVE, noParent: true });
    await drive.save();
    const original = await store.newResource({
      parent: drive.subject,
      isA: BLOGPOST,
      propVals: {
        [core.properties.name]: 'A',
        [core.properties.description]: 'old:x',
        [RELATED]: ['old:x', 'elsewhere'],
      },
    });
    await original.save();

    const { copy } = await copyResource(store, original, {
      parent: drive.subject,
      subjects: new Map([['old:x', 'new:x']]),
      exclude: new Set([core.properties.name]),
      propVals: { [core.properties.shortname]: 'extra' },
    });

    expect(copy.get(core.properties.description)).toBe('new:x');
    expect(copy.get(RELATED)).toEqual(['new:x', 'elsewhere']);
    expect(copy.get(core.properties.name)).toBe(undefined);
    expect(copy.get(core.properties.shortname)).toBe('extra');
  });

  it('seeds a Loro body without leaking the original’s rights through the snapshot', async ({
    expect,
  }) => {
    const { store } = await testStore();
    const drive = await store.newResource({ isA: DRIVE, noParent: true });
    await drive.save();
    const original = await store.newResource({
      parent: drive.subject,
      isA: DOCUMENT_V2,
      propVals: {
        [core.properties.name]: 'Doc',
        [core.properties.read]: [PUBLIC_AGENT],
      },
    });
    original.getLoroDoc()!.getMap('doc').set('intro', 'hello');
    original.markDirty();
    await original.save();

    const { copy, version } = await copyResource(store, original, {
      parent: drive.subject,
    });

    expect(version).toBeTruthy();
    expect(copy.getLoroDoc()!.getMap('doc').get('intro')).toBe('hello');
    expect(copy.get(core.properties.parent)).toBe(drive.subject);
    expect(copy.get(core.properties.read)).toBe(undefined);
    await copy.save();
    expect(copy.get(core.properties.read)).toBe(undefined);
  });

  it('hands the content to newResource so the genesis already has its required properties', async ({
    expect,
  }) => {
    const { store } = await testStore();
    const drive = await store.newResource({ isA: DRIVE, noParent: true });
    await drive.save();
    const original = await store.newResource({
      parent: drive.subject,
      isA: BLOGPOST,
      propVals: { [core.properties.name]: 'Cheese' },
    });
    await original.save();

    const spy = vi.spyOn(store, 'newResource');
    await copyResource(store, original, { parent: drive.subject });

    expect(spy.mock.calls[0][0]?.propVals).toMatchObject({
      [core.properties.name]: 'Cheese',
    });
  });
});

describe('copying a routine', () => {
  const { repeat, repeatOn, status, completedAt, routineLog } =
    taskSchema.properties;
  const routineProps = [repeat, repeatOn, status, completedAt, routineLog];
  // A property list in a different order per run: a Loro map has no fixed one.
  const orders = [
    [repeat, repeatOn, completedAt, routineLog, status],
    [routineLog, status, completedAt, repeatOn, repeat],
    [status, repeat, routineLog, repeatOn, completedAt],
    [repeatOn, completedAt, status, repeat, routineLog],
  ];

  afterEach(() => {
    vi.useRealTimers();
  });

  for (const path of ['new', 'minted', 'body'] as const) {
    for (const [index, order] of orders.entries()) {
      it(`keeps the log, status and schedule as they are (${path}, order ${index})`, async ({
        expect,
      }) => {
        vi.useFakeTimers({ toFake: ['Date'] });
        vi.setSystemTime(new Date(2026, 11, 15, 12));
        const { store, agentDID } = await testStore();
        const drive = await store.newResource({ isA: DRIVE, noParent: true });
        await drive.save();
        const original = await store.newResource({
          parent: drive.subject,
          isA: path === 'body' ? DOCUMENT_V2 : BLOGPOST,
          propVals: {
            [core.properties.name]: 'Gym',
            [status]: [taskSchema.tags.Todo],
            [repeat]: [taskSchema.intervals.weekly],
            [repeatOn]: '2026-12-18',
          },
        });
        // Creating a routine is a user action and still records its plan.
        expect(original.get(routineLog)).toMatchObject([
          { kind: 'plan', rule: 'weekly', target: 1 },
        ]);
        changeRoutineGoal(original, { target: 2, unit: '', personal: true });
        recordRoutineAction(original, agentDID, { kind: 'check', amount: 1 });
        await original.set(status, [taskSchema.tags.Done], false);

        if (path === 'body') {
          original.getLoroDoc()!.getMap('doc').set('intro', 'hello');
          original.markDirty();
        }

        await original.save();
        const values = original.getPropVals();
        const expected = Object.fromEntries(
          routineProps.map(prop => [prop, values[prop]]),
        );
        const rest = Object.keys(values).filter(p => !routineProps.includes(p));
        vi.spyOn(original, 'getPropVals').mockReturnValue(
          Object.fromEntries([...order, ...rest].map(p => [p, values[p]])),
        );

        // The next week: the copied status is no longer this period's check.
        vi.setSystemTime(new Date(2026, 11, 22, 12));
        const minted =
          path === 'minted'
            ? await store.newResource({
                parent: drive.subject,
                isA: BLOGPOST,
                deferGenesis: true,
              })
            : undefined;
        const { copy } = await copyResource(
          store,
          original,
          minted ? { copy: minted } : { parent: drive.subject },
        );

        expect(
          Object.fromEntries(routineProps.map(p => [p, copy.get(p)])),
        ).toEqual(expected);
        await copy.save();
        expect(copy.get(routineLog)).toEqual(expected[routineLog]);
      });
    }
  }

  it('leaves out an excluded schedule without recording a stop', async ({
    expect,
  }) => {
    const { store } = await testStore();
    const drive = await store.newResource({ isA: DRIVE, noParent: true });
    await drive.save();
    const original = await store.newResource({
      parent: drive.subject,
      isA: DOCUMENT_V2,
      propVals: { [repeat]: [taskSchema.intervals.weekly] },
    });
    original.getLoroDoc()!.getMap('doc').set('intro', 'hello');
    original.markDirty();
    await original.save();

    const { copy } = await copyResource(store, original, {
      parent: drive.subject,
      exclude: new Set([repeat]),
    });
    expect(copy.get(repeat)).toBeUndefined();
    expect(copy.get(routineLog)).toEqual(original.get(routineLog));
  });
});
