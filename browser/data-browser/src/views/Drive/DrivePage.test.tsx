// @wc-ignore-file
// @vitest-environment jsdom
import { describe, expect, it, vi } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import { createRoot } from 'react-dom/client';
import { act } from 'react';
import type { DefaultTheme } from 'styled-components';
import type { Resource } from '@tomic/lib';
import { newlyOpenedDrives } from '@helpers/newlyOpenedDrives';
import { ThemeProvider } from '../../../../resource-ui/test/providers.js';
import DrivePage from './DrivePage';

const state = vi.hoisted(() => ({
  childrenLoading: false,
  children: [] as string[],
  drop: undefined as ((files: File[]) => Promise<void>) | undefined,
  settings: { drive: 'did:ad:settings-drive', setDrive: vi.fn() },
  store: {
    isUnhostedDrive: vi.fn(() => false),
    hasCompletedDriveSyncFor: vi.fn(() => false),
    onceDriveSynced: () => () => undefined,
    getResourceAncestry: vi.fn(),
    uploadFiles: vi.fn(),
  },
}));

vi.mock('@tomic/react', () => ({
  Datatype: { MARKDOWN: 'markdown' },
  core: { properties: { description: 'description' } },
  useCanWrite: () => true,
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
vi.mock('@hooks/useVisibleDriveChildren', () => ({
  useVisibleDriveChildren: () => ({
    subjects: state.children,
    allSubjects: state.children,
    loading: state.childrenLoading,
    total: 0,
  }),
}));
vi.mock('@hooks/useSavedDriveToggle', () => ({
  useSavedDriveToggle: () => [false, () => undefined],
}));
vi.mock('@hooks/useDriveHistory', () => ({
  useDriveHistory: () => [[], () => undefined, () => undefined],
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
vi.mock('./EmptyDriveStart', () => ({
  EmptyDriveStart: () => <div>Start this drive</div>,
}));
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
  ResourceList: () => <div />,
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

describe('empty drive actions on first render', () => {
  it.each([
    { child: undefined, leaveWhileLoading: false, show: true },
    { child: 'did:ad:child', leaveWhileLoading: false, show: false },
    { child: undefined, leaveWhileLoading: true, show: false },
  ])(
    'reads local children before showing starters (child=$child, leaveWhileLoading=$leaveWhileLoading)',
    async ({ child, leaveWhileLoading, show }) => {
      vi.useFakeTimers();
      const raw = { subject: 'did:ad:new-drive' } as Resource;
      const resource = { subject: raw.subject, __internalObject: raw };
      const host = document.createElement('div');
      const root = createRoot(host);
      const view = (key = 'first') => (
        <ThemeProvider theme={theme}>
          <DrivePage key={key} resource={resource as never} />
        </ThemeProvider>
      );
      newlyOpenedDrives.add(raw);
      state.childrenLoading = true;

      try {
        await act(async () => root.render(view()));
        expect(host.textContent).not.toContain('Start this drive');

        state.children = child ? [child] : [];
        state.childrenLoading = false;
        await act(async () =>
          root.render(view(leaveWhileLoading ? 'back' : 'first')),
        );
        expect(host.textContent?.includes('Start this drive')).toBe(show);

        // A later visit to this still-unsynced drive uses the normal grace period.
        state.children = [];
        await act(async () => root.render(view('reopened')));
        expect(host.textContent).not.toContain('Start this drive');
        await act(async () => {
          vi.advanceTimersByTime(400);
        });
        expect(host.textContent).toContain('Start this drive');
      } finally {
        await act(async () => root.unmount());
        state.children = [];
        state.childrenLoading = false;
        vi.useRealTimers();
      }
    },
  );

  it.each([
    { local: true, synced: false, loading: false, show: true },
    { local: false, synced: true, loading: false, show: true },
    { local: false, synced: false, loading: false, show: false },
    { local: false, synced: true, loading: true, show: false },
  ])(
    'local=$local synced=$synced loading=$loading shows starters=$show',
    ({ local, synced, loading, show }) => {
      state.store.isUnhostedDrive.mockReturnValue(local);
      state.store.hasCompletedDriveSyncFor.mockReturnValue(synced);
      state.childrenLoading = loading;

      try {
        const html = renderToStaticMarkup(
          <ThemeProvider theme={theme}>
            <DrivePage resource={{ subject: 'did:ad:viewed-drive' } as never} />
          </ThemeProvider>,
        );

        expect(html.includes('Start this drive')).toBe(show);
      } finally {
        state.childrenLoading = false;
        state.store.isUnhostedDrive.mockReturnValue(false);
        state.store.hasCompletedDriveSyncFor.mockReturnValue(false);
      }
    },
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

  it('leaves a drive that is already set alone', async () => {
    state.settings = { drive: 'did:ad:settings-drive', setDrive: vi.fn() };
    const root = createRoot(document.createElement('div'));

    await act(async () => root.render(view()));

    expect(state.settings.setDrive).not.toHaveBeenCalled();

    await act(async () => root.unmount());
  });
});
