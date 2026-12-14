import { describe, expect, it, vi } from 'vitest';
import { Resource, Store, taskSchema } from '@tomic/react';
import { setDone } from './done';

const { status, completedAt } = taskSchema.properties;
const { Todo, Doing, Done } = taskSchema.tags;

async function resource(values: Record<string, unknown> = {}) {
  const store = new Store({ serverUrl: 'https://example.com' });
  store.injectFetch(async () => {
    throw new Error('Unexpected network access');
  });
  const r = new Resource('https://example.com/item');
  r.setStore(store);

  for (const [prop, value] of Object.entries(values)) {
    await r.set(prop, value as never, false);
  }

  const save = vi.spyOn(r, 'save').mockResolvedValue(undefined as never);

  return { r, save };
}

describe('setDone', () => {
  it('marks a resource without a status done by completed-at alone', async () => {
    const { r, save } = await resource();
    await setDone(r, true);
    expect(typeof r.get(completedAt)).toBe('number');
    expect(r.get(status)).toBeUndefined();
    expect(save).toHaveBeenCalled();

    await setDone(r, false);
    expect(r.get(completedAt)).toBeUndefined();
  });

  it('moves a task status along: Done, and Todo when reopened', async () => {
    const { r } = await resource({ [status]: [Doing] });
    await setDone(r, true);
    expect(r.get(status)).toEqual([Done]);
    expect(typeof r.get(completedAt)).toBe('number');

    await setDone(r, false);
    expect(r.get(status)).toEqual([Todo]);
    expect(r.get(completedAt)).toBeUndefined();
  });

  it('stamps a legacy Done row that has no completed-at', async () => {
    const { r } = await resource({ [status]: [Done] });
    // A row from before completed-at: Done, but never stamped.
    r.remove(completedAt);
    await setDone(r, true);
    expect(r.get(status)).toEqual([Done]);
    expect(typeof r.get(completedAt)).toBe('number');
  });
});
