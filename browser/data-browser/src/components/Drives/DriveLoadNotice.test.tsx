// @vitest-environment jsdom
// @wc-ignore-file
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { ThemeProvider } from 'styled-components';
import { afterEach, expect, it, vi } from 'vitest';
import { RootWelcomeLayoutProvider } from '../../context/RootWelcomeLayoutContext';
import { buildTheme } from '../../styling';
import { DialogGlobalContextProvider } from '../Dialog/DialogGlobalContextProvider';
import { DriveLoadNotice, type DriveLoadIssue } from './DriveLoadNotice';

const mocks = vi.hoisted(() => ({ forget: vi.fn(), forgetPeerLink: vi.fn() }));

vi.mock('@tomic/react', async importOriginal => ({
  ...(await importOriginal<typeof import('@tomic/react')>()),
  useStore: () => ({}),
}));
vi.mock('../../helpers/browserPeerSync', () => ({
  forgetPeerLink: (_store: unknown, drive: string) =>
    mocks.forgetPeerLink(drive),
}));
vi.mock('../../hooks/useForgetDrive', () => ({
  useForgetDrive: () => mocks.forget,
}));

// jsdom has no modal <dialog>.
HTMLDialogElement.prototype.showModal = function showModal() {
  this.setAttribute('open', '');
};

HTMLDialogElement.prototype.close = function close() {
  this.removeAttribute('open');
  this.dispatchEvent(new Event('close'));
};

const issues: DriveLoadIssue[] = [
  { key: 'slow', summary: 'Couldn’t load tasks from Work', reason: 'Slow.' },
  {
    key: 'gone',
    summary: 'Couldn’t reach old.example',
    reason: '2 drives there: Garden',
    removable: [
      { subject: 'http://old.example/a', name: 'Garden' },
      { subject: 'http://old.example/b' },
    ],
  },
];

const show = (compact = false) =>
  render(
    <ThemeProvider theme={buildTheme(false, '#1b50d8')}>
      <RootWelcomeLayoutProvider>
        <DialogGlobalContextProvider>
          <DriveLoadNotice
            issues={issues}
            retry={() => undefined}
            busy={false}
            compact={compact}
          />
        </DialogGlobalContextProvider>
      </RootWelcomeLayoutProvider>
    </ThemeProvider>,
  );

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

it('asks first, naming each drive, and then removes exactly those in one go', async () => {
  show();
  const buttons = screen.getAllByText('Remove from my list');
  expect(buttons).toHaveLength(1);
  fireEvent.click(buttons[0]);

  expect(
    await screen.findByText('Remove 2 drives from your list?'),
  ).toBeTruthy();
  expect(screen.getByText(/Nothing in the drives is deleted/)).toBeTruthy();
  // The list can be the only place that holds the address.
  const [named, unnamed] = screen.getByTestId('forget-drives').children;
  expect([...named.childNodes].map(node => node.textContent)).toEqual([
    'Garden',
    'http://old.example/a',
  ]);
  expect(unnamed.textContent).toBe('http://old.example/b');
  expect(mocks.forget).not.toHaveBeenCalled();

  const confirm = screen.getAllByRole('button', {
    name: 'Remove from my list',
  });
  fireEvent.click(confirm.at(-1)!);
  await vi.waitFor(() =>
    expect(mocks.forget.mock.calls).toEqual([
      [['http://old.example/a', 'http://old.example/b']],
    ]),
  );
  expect(mocks.forgetPeerLink.mock.calls.flat()).toEqual([
    'http://old.example/a',
    'http://old.example/b',
  ]);
});

it('keeps everything on Cancel', async () => {
  show();
  fireEvent.click(screen.getByText('Remove from my list'));
  fireEvent.click(await screen.findByRole('button', { name: 'Cancel' }));
  await vi.waitFor(() =>
    expect(screen.queryByTestId('forget-drives')).toBeNull(),
  );
  expect(mocks.forget).not.toHaveBeenCalled();
});

it('has no removal in the sidebar', () => {
  show(true);
  expect(screen.queryByText('Remove from my list')).toBeNull();
});
