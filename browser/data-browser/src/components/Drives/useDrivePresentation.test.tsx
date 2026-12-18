// @vitest-environment jsdom
// @wc-ignore-file
import { act, cleanup, renderHook, waitFor } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import {
  AtomicError,
  core,
  ErrorType,
  Resource,
  server,
  Store,
  StoreContext,
} from '@tomic/react';
import {
  isDrivePlaceholder,
  useDrivePresentation,
} from './useDrivePresentation';

vi.mock('loro-crdt/web', () => import('loro-crdt/nodejs'));

afterEach(cleanup);

const drive = 'atomic:us_drive';

it('only treats the current classless DID drive as a placeholder', () => {
  expect(isDrivePlaceholder('did:ad:us_drive', drive, [])).toBe(true);
  expect(isDrivePlaceholder('atomic:item', drive, [])).toBe(false);
  expect(isDrivePlaceholder(drive, drive, [server.classes.drive])).toBe(false);
  const home = 'https://example.com';
  expect(isDrivePlaceholder(home, home, [])).toBe(false);
});

it('keeps a drive ID out of the label while the same resource fails and recovers', async () => {
  const store = new Store({ connect: false });
  const resource = new Resource(drive);
  resource.loading = false;
  store.addResource(resource);
  const { result } = renderHook(() => useDrivePresentation(drive), {
    wrapper: ({ children }) => (
      <StoreContext.Provider value={store}>{children}</StoreContext.Provider>
    ),
  });
  const handle = result.current.resource;
  expect(result.current).toMatchObject({ label: 'Drive', pending: true });

  for (const error of [
    new AtomicError(
      `DID Resource ${drive} not found locally`,
      ErrorType.NotFound,
    ),
    new AtomicError('Unauthorized', ErrorType.Unauthorized),
  ]) {
    act(() => {
      handle.error = error;
      store.notifyResourceUpdated(handle);
    });
    await waitFor(() => expect(result.current.error).toBe(error));
    expect(result.current).toMatchObject({ label: 'Drive', pending: false });
  }

  act(() => {
    handle.error = undefined;
    handle.applyHydratedValues([
      [core.properties.name, 'Team notes'],
      [core.properties.isA, [server.classes.drive]],
    ]);
    store.notifyResourceUpdated(handle);
  });
  await waitFor(() => expect(result.current.label).toBe('Team notes'));
  expect(result.current.resource).toBe(handle);
  expect(result.current.pending).toBe(false);
  expect(result.current.error).toBeUndefined();
});
