// @vitest-environment jsdom
// @wc-ignore-file
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { PropsWithChildren } from 'react';
import { cleanup, renderHook, waitFor } from '@testing-library/react';
import {
  core,
  dataBrowser,
  StoreContext,
  useResource,
  workSchema,
  type NativeChannel,
} from '@tomic/react';
import { createEmbedStore } from '../../embed/embedStore';
import { TaskTimerProvider, useTaskTimer } from './TaskTimerControl';
import { useTaskLink } from './useTaskLink';

const TASK = 'atomic:far-task';
const DRIVE = 'atomic:far-drive';
const ROW = 'atomic:interval';

vi.mock('@tomic/resource-ui/ResourceUIHost', () => ({
  useResourceUIHost: () => ({}),
}));
vi.mock('../../helpers/tasks/taskTimer', async original => ({
  ...(await original<object>()),
  findTimeLog: async () => ({ latest: { subject: ROW } }),
}));

beforeEach(() => sessionStorage.clear());
afterEach(cleanup);

/** The phone's page, where the task timed last is in a drive the phone does
 * not have. Its interval, in the private drive, is there. */
async function timedElsewhere(name?: string) {
  let answer = () => {};
  const task = new Promise<void>(resolve => (answer = resolve));
  const row = JSON.stringify({
    '@id': ROW,
    [core.properties.parent]: 'atomic:time-table',
    [dataBrowser.properties.about]: TASK,
    [workSchema.properties.start]: 1_000,
    [workSchema.properties.end]: 2_000,
    [workSchema.properties.project]: DRIVE,
    ...(name ? { [core.properties.name]: name } : {}),
  });
  const channel: NativeChannel = {
    async call(method, args) {
      if (method === 'agent') return 'atomic:agent:me';
      if (method === 'init') return true;
      if (method === 'outboxEntries') return [];
      if (method !== 'getResourcesWithSnapshots') return null;
      const subjects = args[0] as string[];
      if (subjects.includes(TASK)) await task;

      return subjects.map(subject => ({
        jsonAd: subject === ROW ? row : null,
        snapshot: null,
      }));
    },
  };
  const { store } = await createEmbedStore(channel);
  const { result } = renderHook(
    () => {
      const resource = useResource(TASK);

      return {
        resource,
        link: useTaskLink(resource),
        timer: useTaskTimer(),
      };
    },
    {
      wrapper: ({ children }: PropsWithChildren) => (
        <StoreContext.Provider value={store}>
          <TaskTimerProvider>{children}</TaskTimerProvider>
        </StoreContext.Provider>
      ),
    },
  );
  await waitFor(() => expect(result.current.timer?.paused).toBe(true));

  return { result, answer };
}

it.each([
  ['Paint the fence', 'Paint the fence'],
  [undefined, 'Task'],
])(
  'a timed task that is not on the device is called what its interval says (%s)',
  async (name, title) => {
    const { result, answer } = await timedElsewhere(name);
    expect(result.current.resource.loading).toBe(true);
    expect(result.current.link.title).toBe(title);

    answer();
    await waitFor(() => expect(result.current.resource.error).toBeTruthy());
    expect(result.current.link.title).toBe(title);
    expect(result.current.timer?.drive).toBe(DRIVE);
  },
);
