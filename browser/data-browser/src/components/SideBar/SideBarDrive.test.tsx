// @wc-ignore-file
// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, render, screen } from '@testing-library/react';
import type { ReactNode } from 'react';
import {
  buildTheme,
  ThemeProvider,
} from '../../../../resource-ui/test/providers';
import { SideBarDrive } from './SideBarDrive';

const DRIVE = 'did:ad:drive';

const state = vi.hoisted(() => ({
  children: [] as string[],
  syncing: false,
  filling: false,
}));

vi.mock('@tomic/react', async importOriginal => ({
  ...(await importOriginal<typeof import('@tomic/react')>()),
  useCanWrite: () => true,
  useStore: () => ({
    getResourceAncestry: async () => [],
    isUnhostedDrive: () => false,
  }),
  useResource: () => ({ stable: {} }),
  useString: () => [undefined],
  useSubject: () => [undefined],
}));

vi.mock('../../helpers/AppSettings', () => ({
  useSettings: () => ({ drive: DRIVE, agent: { subject: 'did:ad:agent:a' } }),
}));
vi.mock('../Drives/useDrivePresentation', () => ({
  useDrivePresentation: () => ({
    resource: { subject: DRIVE },
    error: undefined,
    pending: false,
    label: 'Drive',
  }),
}));
vi.mock('./useSidebarChildren', () => ({
  useSidebarChildren: () => ({
    subjects: state.children,
    loading: false,
    showMore: undefined,
  }),
}));
vi.mock('../Drives/DriveLoading', () => ({
  DriveLoading: () => <p role='status'>Syncing…</p>,
  useDriveActivity: () => ({
    status: { drive: DRIVE },
    syncing: state.syncing,
    blocked: false,
    unreachable: false,
    fetching: false,
    filling: state.filling,
  }),
}));
vi.mock('./SyncStatusLink', () => ({
  SyncStatusLink: () => <p role='status'>Syncing…</p>,
}));
vi.mock('../NewInstanceButton', () => ({
  QuickCreateRow: () => <button title='New Table'>New Table</button>,
}));
vi.mock('./DriveSwitcher', () => ({ DriveSwitcher: () => null }));
vi.mock('../UiHint', () => ({
  UiHint: ({ children }: { children: ReactNode }) => children,
}));
vi.mock('./ResourceSideBar/ResourceSideBar', () => ({
  ResourceSideBar: ({ subject }: { subject: string }) => <div>{subject}</div>,
}));
vi.mock('./ResourceSideBar/DropEdge', () => ({ DropEdge: () => null }));
vi.mock('./ResourceSideBar/SidebarSelection', () => ({
  SidebarSelectionProvider: ({ children }: { children: ReactNode }) => children,
}));
vi.mock('../ResourceGlyph', () => ({ ResourceGlyph: () => null }));
vi.mock('../../hooks/useDesktopDriveRoute', () => ({
  useDesktopDriveRoute: () => 'ready',
}));
vi.mock('../../hooks/useIsPrivateDrive', () => ({
  useIsPrivateDrive: () => false,
}));
vi.mock('../../hooks/useSharedPartName', () => ({
  useSharedPartName: () => () => undefined,
}));
vi.mock('../../hooks/useVisibleDriveChildren', () => ({
  useHiddenDriveSubjects: () => new Set(),
}));
vi.mock('../../helpers/managed/useVaultBackedUp', () => ({
  useVaultBackedUp: () => undefined,
}));
vi.mock('../../hooks/useNewWithoutBackup', () => ({
  useNewWithoutBackup: () => false,
}));
vi.mock('../../helpers/useCurrentSubject', () => ({
  useCurrentSubject: () => [undefined],
}));
vi.mock('../../hooks/useNavigateWithTransition', () => ({
  useNavigateWithTransition: () => vi.fn(),
}));

afterEach(() => {
  cleanup();
  state.children = [];
  state.syncing = false;
  state.filling = false;
});

async function show() {
  render(
    <ThemeProvider theme={buildTheme()}>
      <SideBarDrive onItemClick={() => undefined} />
    </ThemeProvider>,
  );

  return {
    newButton: screen.getByTitle('New Table'),
    // The filling line waits a second before it shows.
    status: await screen.findByRole('status', {}, { timeout: 2000 }),
  };
}

const follows = (a: Element, b: Element) =>
  !!(a.compareDocumentPosition(b) & Node.DOCUMENT_POSITION_FOLLOWING);

/**
 * The sync line comes and goes by itself. Above "New" it moved the row up
 * when the first sync of a new drive ended, around 0.4 s after the row
 * appeared: a click whose press and release fell on either side of that
 * landed on nothing, and no dialog opened (tables.spec createBlankTable).
 */
describe('the sidebar New row', () => {
  it('sits above the sync line of an empty drive', async () => {
    state.syncing = true;
    const { newButton, status } = await show();

    expect(follows(newButton, status)).toBe(true);
  });

  it('sits above the sync line of a drive that is filling', async () => {
    state.children = ['did:ad:child'];
    state.filling = true;
    const { newButton, status } = await show();

    expect(follows(screen.getByText('did:ad:child'), newButton)).toBe(true);
    expect(follows(newButton, status)).toBe(true);
  });
});
