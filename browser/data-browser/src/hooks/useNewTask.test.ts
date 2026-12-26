import { describe, expect, it, vi } from 'vitest';
import { NativeClientDb, taskSchema, type Store } from '@tomic/react';
import { addTaskOnDevice } from './useNewTask';

const { dueDate } = taskSchema.properties;

function page(db: unknown) {
  return {
    getClientDb: () => db,
    applyIncoming: vi.fn(),
  } as unknown as Store;
}

describe('addTaskOnDevice', () => {
  it('has the device save the task in one call, and shows it', async () => {
    const call = vi.fn(async (method: string) =>
      method === 'addTask' ? 'row' : btoa('loro'),
    );
    const store = page(new NativeClientDb({ call }));

    expect(
      await addTaskOnDevice(store, 'drive', 'Call Jan', { due: '2027-01-21' }),
    ).toBe('row');
    expect(call.mock.calls[0]).toEqual([
      'addTask',
      [
        'drive',
        'Call Jan',
        expect.any(String),
        { [dueDate]: '2027-01-21' },
        expect.objectContaining({ name: 'Project tasks', row: 'Task' }),
      ],
    ]);
    expect(store.applyIncoming).toHaveBeenCalledWith(
      expect.objectContaining({ subject: 'row', forceNotify: true }),
    );
  });

  it('returns the saved task also when the page cannot show it yet', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const call = vi.fn(async (method: string) => {
      if (method === 'addTask') return 'row';
      throw new Error('busy');
    });
    const store = page(new NativeClientDb({ call }));
    expect(await addTaskOnDevice(store, 'drive', 'Call Jan')).toBe('row');
  });

  it('leaves it to the page when the device cannot tell the table', async () => {
    const store = page(new NativeClientDb({ call: async () => null }));
    expect(await addTaskOnDevice(store, 'drive', 'Call Jan')).toBeUndefined();
  });

  it('leaves it to the page in a browser, and for a repeat from the last time', async () => {
    const call = vi.fn();
    expect(await addTaskOnDevice(page({}), 'drive', 'Call')).toBeUndefined();
    expect(
      await addTaskOnDevice(
        page(new NativeClientDb({ call })),
        'drive',
        'Call',
        {
          repeat: 'weekly',
          from: 'last',
        },
      ),
    ).toBeUndefined();
    expect(call).not.toHaveBeenCalled();
  });
});
