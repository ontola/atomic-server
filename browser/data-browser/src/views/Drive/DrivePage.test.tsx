// @wc-ignore-file
// @vitest-environment jsdom
import { describe, expect, it, vi } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import { createRoot } from 'react-dom/client';
import { act } from 'react';
import type { DefaultTheme } from 'styled-components';
import { ThemeProvider } from '../../../../resource-ui/test/providers.js';
import DrivePage from './DrivePage';

const state = vi.hoisted(() => ({
  drop: undefined as ((files: File[]) => Promise<void>) | undefined,
  settings: { drive: 'did:ad:settings-drive', setDrive: vi.fn() } as {
    drive: string;
    setDrive: ReturnType<typeof vi.fn>;
    sideBarLocked?: boolean;
  },
  arriving: false,
  syncingDrives: [] as string[],
  children: [] as string[],
  connected: true,
  synced: true,
  canWrite: false,
  store: {
    getResourceAncestry: vi.fn(),
    uploadFiles: vi.fn(),
    hasServer: true,
    getServerUrl: () => 'http://localhost:9883',
    isUnhostedDrive: () => false,
    isLiveSyncedDrive: () => true,
    hasCompletedDriveSyncFor: (): boolean => state.synced,
    normalizeSubject: (s: string) => s,
    outbox: { getEntry: () => undefined },
  },
}));

vi.mock('@tomic/react', () => ({
  Datatype: { MARKDOWN: 'markdown' },
  core: { properties: { description: 'description' } },
  useCanWrite: () => state.canWrite,
  useStore: () => state.store,
}));

vi.mock('react-dropzone', () => ({
  useDropzone: ({ onDrop }: { onDrop: (files: File[]) => Promise<void> }) => {
    state.drop = onDrop;

    return { getRootProps: () => ({}), isDragActive: false };
  },
}));

vi.mock('@tomic/ui/components/Containers', () => ({
  ContainerNarrow: ({ children }: { children: React.ReactNode }) => (
    <div>{children}</div>
  ),
}));
vi.mock('@tomic/ui/components/Button', () => ({
  Button: ({ children }: { children: React.ReactNode }) => (
    <button>{children}</button>
  ),
}));
vi.mock('@helpers/AppSettings', () => ({
  useSettings: () => state.settings,
}));
vi.mock('@tomic/resource-ui/components/EditableTitle', () => ({
  EditableTitle: () => <h1>Drive title</h1>,
}));
vi.mock('@components/SideBar/syncStatus', () => ({
  getSyncLabel: () => 'Syncing, 2 of 5 drives done',
  useSyncActivity: () => ({
    state: 'idle',
    total: state.arriving ? 5 : 0,
    arriving: state.arriving,
    status: {
      serverConnected: state.connected,
      drive: 'did:ad:viewed-drive',
      syncingDrives: state.syncingDrives,
    },
  }),
}));
vi.mock('@tanstack/react-router', () => ({
  Link: ({ to, children }: { to: string; children: React.ReactNode }) => (
    <a href={to}>{children}</a>
  ),
}));
vi.mock('@hooks/useVisibleDriveChildren', () => ({
  useVisibleDriveChildren: () => ({
    subjects: state.children,
    allSubjects: state.children,
    loading: false,
    total: 0,
  }),
}));
vi.mock('@hooks/useSavedDrives', () => ({
  useSavedDrives: () => [[]],
}));
vi.mock('@hooks/useDriveHistory', () => ({
  useDriveHistory: () => [[], () => undefined, () => undefined],
}));
vi.mock('@hooks/useDriveHostingStates', () => ({
  useDriveHostingStates: () => ({
    state: (subject: string) => ({
      kind: 'local',
      label: 'On this device',
      hint: `Hint for ${subject}.`,
    }),
  }),
}));
vi.mock('@hooks/useIsPrivateDrive', () => ({ useIsPrivateDrive: () => false }));
vi.mock('@components/Drives/PrivateDriveBadge', () => ({
  PrivateDriveBadge: () => <span />,
}));
vi.mock('@tomic/resource-ui/components/ResourceDecorations', () => ({
  ResourceCoverImage: () => <div />,
  TitleDecorationAffordances: () => <button>Add icon</button>,
  IconPickerDialog: () => <div />,
}));
vi.mock('@tomic/ui/components/Row', () => ({
  Column: ({ children }: { children: React.ReactNode }) => (
    <div>{children}</div>
  ),
  Row: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
}));
vi.mock('react-icons/fa6', () => ({
  FaGear: () => <svg />,
}));
vi.mock('@tomic/ui/components/Dialog/useDialog', () => ({
  useDialog: () => [{}, vi.fn(), vi.fn(), false],
}));
vi.mock('./EmptyDriveStart', () => ({ default: () => <div>Starters</div> }));
vi.mock('@tomic/ui/components/IconButton/IconButton', () => ({
  IconButton: ({ children }: { children?: React.ReactNode }) => (
    <button>{children}</button>
  ),
}));
vi.mock('./DriveSettingsDialog', () => ({
  DriveSettingsDialog: () => <div />,
}));
vi.mock('./DriveHome', () => ({
  ActivityFeed: () => <div />,
  DrivePeople: () => <div />,
  QuickCreateCards: () => <div />,
  ResourceList: () => <div>Visible resources</div>,
  SectionTitle: ({ children }: { children: React.ReactNode }) => (
    <h2>{children}</h2>
  ),
}));
vi.mock('@hooks/useVectorIndexStatus', () => ({
  useVectorIndexStatus: () => false,
}));
vi.mock('@components/VectorIndexingIndicator', () => ({
  VectorIndexingIndicator: () => <span />,
}));
vi.mock('@components/forms/ValueForm/ValueFormAddButton', () => ({
  ValueFormAddButton: () => <button />,
}));

const theme = {
  darkMode: false,
  colors: { textLight: '#888' },
  radius: '4px',
  margin: 1,
} as unknown as DefaultTheme;

it('defers empty content only for the drive syncing and keeps loaded items visible', () => {
  const page = () =>
    renderToStaticMarkup(
      <ThemeProvider theme={theme}>
        <DrivePage resource={{ subject: 'did:ad:viewed-drive' } as never} />
      </ThemeProvider>,
    );
  state.syncingDrives = ['atomic:viewed-drive'];
  expect(page()).toContain('Syncing…');
  expect(page()).not.toContain('Nothing here yet.');
  state.children = ['atomic:item'];
  expect(page()).toContain('Visible resources');
  state.children = [];
  state.syncingDrives = ['atomic:another-drive'];
  expect(page()).toContain('Nothing here yet.');
  state.syncingDrives = [];
});

it('says on a closed sidebar that other drives are coming in, with the count', () => {
  const page = () =>
    renderToStaticMarkup(
      <ThemeProvider theme={theme}>
        <DrivePage resource={{ subject: 'did:ad:viewed-drive' } as never} />
      </ThemeProvider>,
    );
  state.children = ['atomic:item'];
  state.arriving = true;
  expect(page()).toMatch(
    /<a href="[^"]*section=sync">.*Syncing, 2 of 5 drives done<\/span><\/a>/,
  );

  // The sidebar's own button spins there.
  state.settings.sideBarLocked = true;
  expect(page()).not.toContain('Syncing');
  state.children = [];
  state.settings.sideBarLocked = undefined;
  state.arriving = false;
});

it('waits for a server that does not answer instead of calling the drive empty', async () => {
  state.connected = false;
  state.synced = false;
  state.canWrite = true;
  const host = document.createElement('div');
  const root = createRoot(host);
  const show = () =>
    act(async () => {
      root.render(
        <ThemeProvider theme={theme}>
          <DrivePage resource={{ subject: 'did:ad:viewed-drive' } as never} />
        </ThemeProvider>,
      );
      await new Promise(resolve => setTimeout(resolve, 500));
    });

  await show();
  expect(host.textContent).toContain('Waiting for the server.');
  expect(host.textContent).not.toContain('Starters');

  // Connected, but its first sync has not started: still no verdict.
  state.connected = true;
  await show();
  expect(host.textContent).toContain('Loading…');
  expect(host.textContent).not.toContain('Starters');

  state.synced = true;
  await show();
  // The starters are loaded lazily.
  await vi.waitFor(async () => {
    await act(async () => undefined);
    expect(host.textContent).toContain('Starters');
  });
  await act(async () => root.unmount());
  state.canWrite = false;
});

describe('drive root file drops', () => {
  it.each([1, 2])(
    'uploads %i dropped file(s) beneath the displayed drive, not the settings drive',
    async fileCount => {
      state.drop = undefined;
      state.store.uploadFiles.mockClear();
      state.store.uploadFiles.mockResolvedValue([]);
      const resource = { subject: 'did:ad:viewed-drive' };
      const files = Array.from(
        { length: fileCount },
        (_, index) =>
          new File([`file ${index}`], `file-${index}.txt`, {
            type: 'text/plain',
          }),
      );

      renderToStaticMarkup(
        <ThemeProvider theme={theme}>
          <DrivePage resource={resource as never} />
        </ThemeProvider>,
      );

      expect(state.drop).toBeTypeOf('function');
      await state.drop!(files);

      expect(state.store.uploadFiles).toHaveBeenCalledWith(
        files,
        resource.subject,
        { optimistic: undefined },
      );
    },
  );
});

it('shows where the drive is hosted next to its title, explained on hover', () => {
  const html = renderToStaticMarkup(
    <ThemeProvider theme={theme}>
      <DrivePage resource={{ subject: 'did:ad:viewed-drive' } as never} />
    </ThemeProvider>,
  );

  expect(html).toMatch(
    /<h1>Drive title<\/h1><span title="Hint for did:ad:viewed-drive\."[^>]*>.*On this device<\/span>/,
  );
});

describe('adopting the viewed drive', () => {
  const view = () => (
    <ThemeProvider theme={theme}>
      <DrivePage resource={{ subject: 'did:ad:viewed-drive' } as never} />
    </ThemeProvider>
  );

  it('does not set the drive while rendering', () => {
    state.settings = { drive: '', setDrive: vi.fn() };

    renderToStaticMarkup(view());

    // Setting it in render updates AppSettingsContextProvider mid-render.
    expect(state.settings.setDrive).not.toHaveBeenCalled();
  });

  it('sets the viewed drive after mounting when none is set', async () => {
    state.settings = { drive: '', setDrive: vi.fn() };
    const root = createRoot(document.createElement('div'));

    await act(async () => root.render(view()));

    expect(state.settings.setDrive).toHaveBeenCalledWith('did:ad:viewed-drive');

    await act(async () => root.unmount());
  });

  it('does not offer to switch to the current drive under its other address', () => {
    state.settings = { drive: 'atomic:viewed-drive', setDrive: vi.fn() };
    expect(renderToStaticMarkup(view())).not.toContain('Set as current drive');
    state.settings.drive = 'atomic:elsewhere';
    expect(renderToStaticMarkup(view())).toContain('Set as current drive');
  });

  it('leaves a drive that is already set alone', async () => {
    state.settings = { drive: 'did:ad:settings-drive', setDrive: vi.fn() };
    const root = createRoot(document.createElement('div'));

    await act(async () => root.render(view()));

    expect(state.settings.setDrive).not.toHaveBeenCalled();

    await act(async () => root.unmount());
  });
});
