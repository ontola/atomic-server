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
  settings: { drive: 'did:ad:settings-drive', setDrive: vi.fn() },
  syncingDrives: [] as string[],
  children: [] as string[],
  store: {
    getResourceAncestry: vi.fn(),
    uploadFiles: vi.fn(),
  },
}));

vi.mock('@tomic/react', () => ({
  Datatype: { MARKDOWN: 'markdown' },
  core: { properties: { description: 'description' } },
  useCanWrite: () => false,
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
  useSyncStatus: () => ({
    serverConnected: true,
    syncingDrives: state.syncingDrives,
  }),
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
      label: 'Local',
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
vi.mock('./EmptyDriveStart', () => ({ EmptyDriveStart: () => <div /> }));
vi.mock('@tomic/ui/components/IconButton/IconButton', () => ({
  IconButton: ({ children }: { children?: React.ReactNode }) => (
    <button>{children}</button>
  ),
}));
vi.mock('@components/SideBar/GettingStartedPanel', () => ({
  GettingStartedPanel: () => <div />,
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
    /<h1>Drive title<\/h1><span title="Hint for did:ad:viewed-drive\."[^>]*>.*Local<\/span>/,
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
