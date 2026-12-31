// @wc-ignore-file
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { core, Resource, Store } from '@tomic/react';
import { subscribeWithin } from './subscribeWithin';

const { parent, name } = core.properties;
const TABLE = 'atomic:table';

let store: Store;

function put(subject: string, values: Record<string, unknown>) {
  const resource = new Resource(subject);
  resource.applyHydratedValues(Object.entries(values) as never);
  resource.loading = false;
  store.addResource(resource, { skipCommitCompare: true });
}

/** How often it told of a change, once that has settled. */
function follow(subject = TABLE) {
  const changed = vi.fn();
  const stop = subscribeWithin(store, subject, changed);

  return {
    stop,
    told: () => {
      vi.runAllTimers();
      const times = changed.mock.calls.length;
      changed.mockClear();

      return times;
    },
  };
}

beforeEach(() => {
  vi.useFakeTimers();
  store = new Store({ connect: false });
  put(TABLE, { [name]: 'Recipes' });
  put('atomic:soup', { [parent]: TABLE, [name]: 'Soup' });
});

afterEach(() => {
  vi.useRealTimers();
});

it('tells of a row that is added, changed, moved and deleted', () => {
  const { told } = follow();
  expect(told()).toBe(0);

  put('atomic:pie', { [parent]: TABLE, [name]: 'Pie' });
  expect(told()).toBe(1);
  put('atomic:pie', { [parent]: TABLE, [name]: 'Apple pie' });
  expect(told()).toBe(1);
  put('atomic:pie', { [parent]: 'atomic:other', [name]: 'Apple pie' });
  expect(told()).toBe(1);

  store.removeResource('atomic:soup');
  expect(told()).toBe(1);
});

it('tells once of many rows together', () => {
  const { told } = follow();

  for (let nth = 0; nth < 50; nth++)
    put(`atomic:row${nth}`, { [parent]: TABLE, [name]: `Row ${nth}` });

  expect(told()).toBe(1);
});

it('says nothing of a row that is read again as it was, or of another place', () => {
  const { told } = follow();
  put('atomic:pie', { [parent]: TABLE, [name]: 'Pie' });
  told();

  put('atomic:pie', { [parent]: TABLE, [name]: 'Pie' });
  put('atomic:elsewhere', { [parent]: 'atomic:other', [name]: 'Pie' });
  // In a row of it, not in it.
  put('atomic:step', { [parent]: 'atomic:pie', [name]: 'Bake' });
  store.removeResource('atomic:elsewhere');

  expect(told()).toBe(0);
});

it('stops when asked, also with a change on its way', () => {
  const { stop, told } = follow();
  put('atomic:pie', { [parent]: TABLE, [name]: 'Pie' });
  stop();
  put('atomic:cake', { [parent]: TABLE, [name]: 'Cake' });

  expect(told()).toBe(0);
});
