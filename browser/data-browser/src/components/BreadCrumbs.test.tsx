// @vitest-environment jsdom
// @wc-ignore-file
import { cleanup, fireEvent, render } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { ThemeProvider, type DefaultTheme } from 'styled-components';
import { BreadCrumbs, setCrumbHint } from './BreadCrumbs';

type Node = {
  title?: string;
  parent?: string;
  /** The store was told it may not be read. */
  unauthorized?: boolean;
  drive?: boolean;
  /** Read, of a class, without a name: the person's own untitled folder. */
  folder?: boolean;
};

const tree: Record<string, Node> = {
  'https://x/drive': { title: 'My drive' },
  'https://x/folder': { title: 'Folder', parent: 'https://x/drive' },
  'https://x/doc': { title: 'A document', parent: 'https://x/folder' },
  // Shared with the reader: a page whose drive they cannot read (#3371).
  'atomic:theirDrive': {},
  'atomic:sharedPage': { title: 'Plans', parent: 'atomic:theirDrive' },
  'atomic:unnamedDrive': { drive: true },
  'atomic:inUnnamed': { title: 'Notes', parent: 'atomic:unnamedDrive' },
  'atomic:secret': { unauthorized: true },
  'atomic:untitledFolder': { folder: true },
  'atomic:inUntitled': { title: 'Todo', parent: 'atomic:untitledFolder' },
};

vi.mock('@tomic/react', () => ({
  core: { properties: { parent: 'parent' } },
  server: { classes: { drive: 'drive' } },
  useResource: (subject: string) => ({
    subject,
    loading: !tree[subject],
    error: tree[subject]?.unauthorized ? new Error('Unauthorized') : undefined,
    isUnauthorized: () => !!tree[subject]?.unauthorized,
    getClasses: () =>
      tree[subject]?.drive
        ? ['drive']
        : tree[subject]?.folder
          ? ['folder']
          : [],
  }),
  // As the real hook: the subject when there is no name.
  useTitle: (r: { subject: string }) => [
    tree[r.subject] ? (tree[r.subject].title ?? r.subject) : '',
  ],
  useString: (r: { subject: string }) => [tree[r.subject]?.parent],
}));

const theme = {
  size: () => '1rem',
  fontFamily: 'sans-serif',
  radius: '4px',
  colors: { text: '#000', textLight: '#666', bg2: '#ddd' },
} as unknown as DefaultTheme;

afterEach(cleanup);

it('shows the chain from the drive to the resource', () => {
  const { container } = render(
    <ThemeProvider theme={theme}>
      <BreadCrumbs subject='https://x/doc' />
    </ThemeProvider>,
  );

  expect(container.textContent).toBe('My drive/Folder/A document');
});

it('makes ancestors tappable but not the current resource', () => {
  const onNavigate = vi.fn();
  const { getByText, container } = render(
    <ThemeProvider theme={theme}>
      <BreadCrumbs subject='https://x/doc' onNavigate={onNavigate} />
    </ThemeProvider>,
  );

  fireEvent.click(getByText('Folder'));
  expect(onNavigate).toHaveBeenCalledWith('https://x/folder');
  expect(container.querySelectorAll('button')).toHaveLength(2);
});

it('shows only the name for a drive', () => {
  const { container } = render(
    <ThemeProvider theme={theme}>
      <BreadCrumbs subject='https://x/drive' />
    </ThemeProvider>,
  );

  expect(container.textContent).toBe('My drive');
});

it('shows the titles the app passed until the resource is read', () => {
  setCrumbHint('https://x/new', {
    title: 'Plans',
    parent: 'https://x/drive',
    parentTitle: 'Drive as the app calls it',
  });
  const { container } = render(
    <ThemeProvider theme={theme}>
      <BreadCrumbs subject='https://x/new' />
    </ThemeProvider>,
  );

  // The drive is read already: its own title wins over the app's.
  expect(container.textContent).toBe('My drive/Plans');
});

it('names a drive the reader cannot read by what the app knows of it', () => {
  const view = (subject: string) =>
    render(
      <ThemeProvider theme={theme}>
        <BreadCrumbs subject={subject} />
      </ThemeProvider>,
    ).container;

  expect(view('atomic:sharedPage').textContent).toBe('Shared with me/Plans');
  cleanup();
  expect(view('atomic:inUnnamed').textContent).toBe('Drive/Notes');
  cleanup();
  // Read, but without a name: the reader's own folder, not a share.
  expect(view('atomic:inUntitled').textContent).toBe('Untitled/Todo');
  cleanup();

  setCrumbHint('atomic:sharedPage', {
    parent: 'atomic:theirDrive',
    parentTitle: 'Their drive',
  });
  expect(view('atomic:sharedPage').textContent).toBe('Their drive/Plans');
});

it('does not put a page it may not read in the drive it was opened from', () => {
  setCrumbHint('atomic:secret', {
    title: 'Secret',
    parent: 'https://x/drive',
    parentTitle: 'Household',
  });
  const { container } = render(
    <ThemeProvider theme={theme}>
      <BreadCrumbs subject='atomic:secret' />
    </ThemeProvider>,
  );

  expect(container.textContent).toBe('Secret');
});
