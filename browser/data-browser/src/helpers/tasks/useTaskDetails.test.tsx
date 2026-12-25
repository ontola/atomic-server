// @vitest-environment jsdom
// @wc-ignore-file
import { cleanup, renderHook } from '@testing-library/react';
import { afterEach, expect, it } from 'vitest';
import {
  core,
  dataBrowser,
  Resource,
  server,
  Store,
  StoreContext,
  taskSchema,
  type JSONValue,
} from '@tomic/react';
import { useTaskDetails } from '@tomic/resource-ui/hooks/useTaskDetails';

const { properties, tags, intervals } = taskSchema;
const { isA, name, parent, recommends } = core.properties;

afterEach(cleanup);

async function details(resources: Record<string, Record<string, JSONValue>>) {
  const store = new Store({ serverUrl: 'https://example.com', connect: false });
  const all = {
    'atomic:drive': { [isA]: [server.classes.drive], [name]: 'Studio' },
    'atomic:table': {
      [isA]: [dataBrowser.classes.table],
      [name]: 'Project tasks',
    },
    'atomic:row-class': {
      [isA]: [core.classes.class],
      [recommends]: [properties.status],
    },
    'atomic:agent:mira': { [isA]: [core.classes.agent], [name]: 'Mira' },
    'atomic:agent:nameless': { [isA]: [core.classes.agent] },
    ...resources,
  };

  for (const [subject, props] of Object.entries(all)) {
    const resource = new Resource(subject);
    resource.setStore(store);

    for (const [property, value] of Object.entries(props)) {
      await resource.set(property, value, false);
    }

    store.addResource(resource);
  }

  const subjects = Object.keys(resources);

  return renderHook(() => useTaskDetails(subjects), {
    wrapper: ({ children }) => (
      <StoreContext.Provider value={store}>{children}</StoreContext.Provider>
    ),
  }).result.current;
}

it('says where a task is, when it is due and whose it is', async () => {
  const row = {
    [isA]: ['atomic:row-class'],
    [parent]: 'atomic:table',
    [properties.dueDate]: '2020-12-01',
    [properties.assignees]: ['atomic:agent:mira', 'atomic:agent:nameless'],
  };
  const found = await details({
    'atomic:open': row,
    'atomic:done': { ...row, [properties.status]: [tags.Done] },
    'atomic:loose': { ...row, [parent]: 'atomic:drive' },
  });

  expect(found.get('atomic:open')?.done).toBe(false);
  expect(found.get('atomic:open')?.text).toMatch(
    /^Project tasks · Due .*1.* · Mira$/,
  );
  // Done: when it was due is no news.
  expect(found.get('atomic:done')).toEqual({
    done: true,
    text: 'Project tasks · Mira',
  });
  expect(found.get('atomic:loose')?.text).toMatch(/^Due .* · Mira$/);
});

it('counts a routine and is done for its period only', async () => {
  const now = Date.now();
  const routine = (at: number, amount: number) => ({
    [isA]: ['atomic:row-class'],
    [parent]: 'atomic:table',
    [properties.status]: [tags.Todo],
    [properties.repeat]: [intervals.daily],
    [properties.routineLog]: [
      {
        kind: 'plan',
        id: 'g',
        rule: 'daily',
        target: 2,
        unit: '',
        personal: false,
        at: at - 1000,
      },
      {
        kind: 'check',
        id: 'c',
        plan: 'g',
        agent: 'atomic:agent:mira',
        amount,
        at,
        recordedAt: at,
      },
    ],
  });
  const found = await details({
    'atomic:half': routine(now, 1),
    'atomic:full': routine(now, 2),
    'atomic:before': routine(now - 3 * 86_400_000, 2),
  });

  expect(found.get('atomic:half')?.done).toBe(false);
  expect(found.get('atomic:half')?.text).toContain('Project tasks · 1/2');
  expect(found.get('atomic:full')?.done).toBe(true);
  expect(found.get('atomic:before')?.done).toBe(false);
});

it('opens a subtask again in the next round of its repeating parent', async () => {
  const now = Date.now();
  const row = { [isA]: ['atomic:row-class'], [parent]: 'atomic:table' };
  const tick = (at: number) => ({
    ...row,
    [parent]: 'atomic:chore',
    [properties.completedAt]: at,
  });
  const found = await details({
    'atomic:chore': {
      ...row,
      [name]: 'Clean the kitchen',
      [properties.repeat]: [intervals.daily],
    },
    'atomic:today': tick(now),
    'atomic:before': tick(now - 3 * 86_400_000),
  });

  expect(found.get('atomic:today')).toEqual({
    done: true,
    text: 'Clean the kitchen',
  });
  expect(found.get('atomic:before')?.done).toBe(false);
});

it('leaves out what is no task, also when it is assigned', async () => {
  const found = await details({
    'atomic:doc': {
      [isA]: [dataBrowser.classes.documentV2],
      [properties.assignees]: ['atomic:agent:mira'],
    },
  });
  expect(found.size).toBe(0);
});
