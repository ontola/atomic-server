// @vitest-environment jsdom
// @wc-ignore-file
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { ThemeProvider } from 'styled-components';
import { buildTheme } from '../../styling';
import { NewMessageDialogBody } from './NewMessageDialog';

const mocks = vi.hoisted(() => ({
  people: [] as string[],
  canWrite: true,
  isPrivate: false,
  share: vi.fn(),
}));

vi.mock('@tomic/react', async importOriginal => ({
  ...(await importOriginal<typeof import('@tomic/react')>()),
  useCurrentAgent: () => [{ subject: 'did:ad:agent:me' }],
  useResource: (subject: string) => ({ subject }),
  useCanWrite: () => mocks.canWrite,
  useString: () => ['Sam'],
}));
vi.mock('../../helpers/AppSettings', () => ({
  useSettings: () => ({ drive: 'did:ad:drive' }),
}));
vi.mock('../../hooks/useIsPrivateDrive', () => ({
  useIsPrivateDrive: () => mocks.isPrivate,
}));
vi.mock('../../components/Share/shareDialogState', () => ({
  openShareDialog: mocks.share,
}));
vi.mock('../../components/ResourceGlyph', () => ({
  ResourceGlyph: () => null,
}));
vi.mock('@tomic/resource-ui/hooks/useAgentOptions', () => ({
  useDriveMembers: () => ['did:ad:agent:me', ...mocks.people],
}));
vi.mock('../../helpers/conversations/useConversations', () => ({
  useOpenConversation: () => ({ openConversation: vi.fn(), busy: false }),
}));
vi.mock('../../components/Dialog', () => {
  const Part = ({ children }: React.PropsWithChildren) => <div>{children}</div>;

  return { Dialog: { Title: Part, Content: Part, Actions: Part } };
});

const onDone = vi.fn();
const open = () =>
  render(
    <ThemeProvider theme={buildTheme(false, '#1A0A64')}>
      <NewMessageDialogBody onDone={onDone} />
    </ThemeProvider>,
  );
const invite = () => screen.queryByRole('button', { name: 'Invite someone' });

beforeEach(() => {
  vi.clearAllMocks();
  Object.assign(mocks, { people: [], canWrite: true, isPrivate: false });
});
afterEach(cleanup);

it('offers to invite someone while you are alone in the drive', () => {
  open();
  expect(screen.getByText('Nobody else is in this drive yet.')).toBeTruthy();
  fireEvent.click(invite()!);
  expect(onDone).toHaveBeenCalledOnce();
  expect(mocks.share).toHaveBeenCalledWith('did:ad:drive');
});

it('leaves the invite out once you type an Atomic ID', () => {
  open();
  fireEvent.change(screen.getByLabelText('Who'), { target: { value: 'did' } });
  expect(invite()).toBeNull();
});

it.each([
  ['someone else is there', { people: ['did:ad:agent:sam'] }],
  ['the drive is your personal one', { isPrivate: true }],
  ['you cannot share the drive', { canWrite: false }],
])('leaves the invite out when %s', (_, given) => {
  Object.assign(mocks, given);
  open();
  expect(invite()).toBeNull();
});
