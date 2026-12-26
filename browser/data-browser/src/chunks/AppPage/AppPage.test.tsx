// @vitest-environment jsdom
// @wc-ignore-file
import { act, cleanup, render } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { ThemeProvider } from 'styled-components';
import { core, Resource, server, Store, StoreContext } from '@tomic/react';
import { buildTheme } from '../../styling';
import { CustomContextItemsProvider } from '@tomic/resource-ui/components/ResourceContextMenu/CustomContextItemsContext';
import { AppPage } from './index';

const DRIVE_PROP = 'https://atomicdata.dev/properties/drive';
const A = 'atomic:driveA';
const B = 'atomic:driveB';
const FOLDER = 'atomic:folder';
const APP = 'atomic:app';

/** Every frame that started, with the drive it was given. */
const frames: string[] = [];

vi.mock('./AppFrame', async () => {
  const { useEffect } = await import('react');

  return {
    AppFrame: ({ drive }: { drive: string }) => {
      useEffect(() => {
        frames.push(drive);
      }, [drive]);

      return <output>{drive}</output>;
    },
  };
});

let store: Store;
/** Ancestors this page has not read yet, by what reading them brings. */
let remote: Map<string, Promise<Resource>>;

function resource(subject: string, values: Record<string, unknown>) {
  const made = new Resource(subject);
  made.applyHydratedValues(Object.entries(values) as never);

  return made;
}

const drive = (subject: string) =>
  resource(subject, { [core.properties.isA]: [server.classes.drive] });

const child = (subject: string, parent: string, stamp?: string) =>
  resource(subject, {
    [core.properties.parent]: parent,
    ...(stamp ? { [DRIVE_PROP]: stamp } : {}),
  });

function unreadable(subject: string) {
  const refused = new Resource(subject);
  refused.setError(new Error('Unauthorized'));

  return refused;
}

beforeEach(() => {
  frames.length = 0;
  remote = new Map();
  store = new Store({ serverUrl: 'http://localhost:9883' });
  store.setDrive(B);
  const read = store.getResource.bind(store);
  vi.spyOn(store, 'getResource').mockImplementation((async (
    subject: string,
  ) => {
    const arriving = remote.get(subject);
    if (!arriving) return read(subject);
    const arrived = await arriving;
    store.addResource(arrived);

    return arrived;
  }) as never);
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

async function open(app: Resource) {
  store.addResource(app);
  const page = () => (
    <StoreContext.Provider value={store}>
      <ThemeProvider theme={buildTheme(false, '#1b50d8')}>
        <CustomContextItemsProvider>
          <AppPage resource={store.resources.get(APP)!} />
        </CustomContextItemsProvider>
      </ThemeProvider>
    </StoreContext.Provider>
  );
  const view = render(page());
  await act(async () => {});

  return { again: () => act(async () => view.rerender(page())) };
}

it('runs an app of another drive in that drive, not in the open one', async () => {
  store.addResource(drive(A));
  store.addResource(child(FOLDER, A));
  await open(child(APP, FOLDER));

  expect(frames).toEqual([A]);
});

it('goes by the parents when the stamp is of the drive a folder left', async () => {
  store.addResource(drive(A));
  store.addResource(child(FOLDER, A, B));
  await open(child(APP, FOLDER, B));

  expect(frames).toEqual([A]);
});

it('shows the loader until the ancestors are read, and starts one frame', async () => {
  let arrive!: (folder: Resource) => void;
  remote.set(FOLDER, new Promise(resolve => (arrive = resolve)));
  remote.set(A, Promise.resolve(drive(A)));
  const { again } = await open(child(APP, FOLDER, B));

  expect(document.querySelector('output')).toBeNull();
  expect(frames).toEqual([]);

  await act(async () => arrive(child(FOLDER, A, B)));
  expect(frames).toEqual([A]);

  // The folder moves on: a running app is not restarted.
  await act(async () => {
    store.addResource(child(FOLDER, B), { skipCommitCompare: true });
  });
  await again();
  expect(frames).toEqual([A]);
});

it('uses the stamp when the person may not read the ancestors', async () => {
  remote.set(FOLDER, Promise.resolve(unreadable(FOLDER)));
  await open(child(APP, FOLDER, A));

  expect(frames).toEqual([A]);
});

it('falls back to the open drive when nothing says which drive it is', async () => {
  remote.set(FOLDER, Promise.resolve(unreadable(FOLDER)));
  await open(child(APP, FOLDER));

  expect(frames).toEqual([B]);
});

it('does not wait forever for an ancestor that never arrives', async () => {
  vi.useFakeTimers();
  remote.set(FOLDER, new Promise(() => undefined));
  await open(child(APP, FOLDER));
  expect(frames).toEqual([]);

  await act(async () => {
    await vi.advanceTimersByTimeAsync(15_000);
  });
  expect(frames).toEqual([B]);
});

it('survives parents that form a loop', async () => {
  store.addResource(child(FOLDER, APP));
  await open(child(APP, FOLDER));

  expect(frames).toEqual([B]);
});

it('keeps the spelling of the open drive when it is the same drive', async () => {
  store.setDrive('did:ad:driveB');
  await open(child(APP, B, B));

  expect(frames).toEqual(['did:ad:driveB']);
});
