// @vitest-environment jsdom
// @wc-ignore-file
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from '@testing-library/react';
import {
  core,
  Resource,
  server,
  Store,
  StoreContext,
  taskSchema,
} from '@tomic/react';
import { taskInvitesOf } from '@tomic/resource-ui/helpers/taskInvites';
import { ThemeProvider } from 'styled-components';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { buildTheme } from '../../styling';
import { InviteByEmail } from './InviteByEmail';

const mocks = vi.hoisted(() => ({
  account: undefined as boolean | undefined,
  createLink: vi.fn(),
  send: vi.fn(),
  record: vi.fn(),
}));

vi.mock('react-hot-toast', () => ({
  default: { success: vi.fn(), error: vi.fn() },
}));
vi.mock('../../hooks/useAccountState', () => ({
  useAccountState: () => ({
    status: mocks.account ? 'signed-in' : 'none',
    linked: !!mocks.account,
  }),
}));
vi.mock('../../hooks/usePrivateDrive', () => ({
  usePrivateDrive: () => ({ privateDrive: 'did:ad:home', loading: false }),
}));
vi.mock('../../helpers/managed/shareInvites', () => ({
  sendShareInvites: mocks.send,
}));
vi.mock('../../helpers/pendingInvites', () => ({
  savePendingInvites: mocks.record,
}));
vi.mock('../Share/useCreateInviteLink', () => ({
  useCreateInviteLink: () => mocks.createLink,
}));
vi.mock('../Share/useEditorSeats', () => ({
  useEditorSeats: () => undefined,
  describeEditorSeats: () => '',
}));
vi.mock('../HostingHint', () => ({ HostingHint: () => 'hosting hint' }));

const email = 'marit@example.com';
const me = 'did:ad:agent:joep';
const token = btoa(
  JSON.stringify({ 'https://atomicdata.dev/properties/signature': 'signed' }),
);
const link = `https://example.com/app/invite?token=${encodeURIComponent(token)}`;
const writeText = vi.fn();

beforeEach(() => {
  mocks.account = undefined;
  mocks.createLink.mockReset().mockResolvedValue(link);
  mocks.send.mockReset().mockResolvedValue(undefined);
  mocks.record.mockReset().mockResolvedValue(['did:ad:contact']);
  writeText.mockReset().mockResolvedValue(undefined);
  Object.defineProperty(navigator, 'clipboard', {
    value: { writeText },
    configurable: true,
  });
});
afterEach(cleanup);

async function open(
  kind: 'resource' | 'drive' = 'resource',
  replace?: string,
  inDrive = 'https://example.com/drive',
  taskClasses: string[] = [],
) {
  const store = new Store({ serverUrl: 'https://example.com', connect: false });
  store.injectFetch(async () => {
    throw new Error('Unexpected network access');
  });
  vi.spyOn(store, 'getAgent').mockReturnValue({ subject: me } as never);

  const add = async (id: string, name: string, isA: string[]) => {
    const resource = new Resource(`https://example.com/${id}`);
    resource.setStore(store);
    await resource.set(core.properties.name, name, false);
    await resource.set(core.properties.isA, isA, false);
    resource.loading = false;
    store.addResource(resource);
    vi.spyOn(resource, 'save').mockResolvedValue('persisted');
    vi.spyOn(resource, 'destroy').mockResolvedValue(undefined);

    return resource;
  };

  const task = await add('task', 'Book the venue', taskClasses);
  const drive = await add('drive', 'Team offsite', [server.classes.drive]);
  const contact = await add('contact', email, []);
  vi.spyOn(store, 'getResource').mockResolvedValue(contact as never);
  const onDone = vi.fn();
  render(
    <StoreContext.Provider value={store}>
      <ThemeProvider theme={buildTheme(false, '#1b50d8')}>
        <InviteByEmail
          email={email}
          subject={task.subject}
          drive={inDrive}
          invite={{ kind, target: kind === 'drive' ? drive : task }}
          replace={replace}
          onBack={vi.fn()}
          onDone={onDone}
        />
      </ThemeProvider>
    </StoreContext.Provider>,
  );

  return { task, contact, onDone };
}

const body = () => document.body.textContent ?? '';
const press = (name: string) =>
  fireEvent.click(screen.getByRole('button', { name }));

it('makes, saves and sends nothing before the button is pressed', async () => {
  mocks.account = true;
  const { task } = await open();
  expect(body()).toContain(email);
  expect(body()).toContain(
    `${email} can open and edit “Book the venue” and what is inside it. They get no access to the rest of the drive.`,
  );
  expect(body()).toContain('works for one person and expires after 30 days');
  expect(body()).toContain('assigned once they accept');
  // Nothing about whether this address has an account.
  expect(body()).not.toMatch(/account|registered|sign up/i);
  expect(mocks.createLink).not.toHaveBeenCalled();
  expect(mocks.record).not.toHaveBeenCalled();
  expect(mocks.send).not.toHaveBeenCalled();
  expect(taskInvitesOf(task)).toEqual([]);
});

it('mails the invite with an account, without the address on the task', async () => {
  mocks.account = true;
  const { task, onDone } = await open();
  press('Send invite');
  await waitFor(() => expect(onDone).toHaveBeenCalled());
  expect(mocks.createLink).toHaveBeenCalledExactlyOnceWith({
    write: true,
    maxUsages: 1,
  });
  expect(mocks.send).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({
      emails: [email],
      link,
      title: 'Book the venue',
      write: true,
      task: true,
    }),
  );
  expect(taskInvitesOf(task)).toEqual([
    expect.objectContaining({ by: me, contact: 'did:ad:contact' }),
  ]);
  const stored = JSON.stringify(task.getPropVals());
  expect(stored).not.toContain(email);
  expect(stored).not.toContain(token);
  expect(task.get(taskSchema.properties.assignees)).toBeUndefined();
});

it('records no address in the drive the task is in', async () => {
  const { task } = await open('resource', undefined, 'did:ad:home');
  press('Copy invite link');
  await screen.findByLabelText('Invite link');
  expect(mocks.record).not.toHaveBeenCalled();
  expect(taskInvitesOf(task)[0].contact).toBeUndefined();
});

it('takes the invite back when the mail fails, and stays open', async () => {
  mocks.account = true;
  mocks.send.mockRejectedValue(new Error('Try again later'));
  const { task, contact, onDone } = await open();
  press('Send invite');
  await waitFor(() => expect(body()).toContain('Try again later'));
  expect(taskInvitesOf(task)).toEqual([]);
  expect(contact.destroy).toHaveBeenCalled();
  expect(onDone).not.toHaveBeenCalled();
});

it('sends nothing when the task cannot reach its server', async () => {
  mocks.account = true;
  const { task } = await open();
  vi.mocked(task.save).mockResolvedValue('offline');
  press('Send invite');
  await waitFor(() => expect(body()).toContain('This device is offline'));
  expect(mocks.send).not.toHaveBeenCalled();
  expect(taskInvitesOf(task)).toEqual([]);
});

it.each([
  ['allows', undefined],
  ['refuses', new Error('NotAllowedError')],
])(
  'shows the link to send yourself when the clipboard %s',
  async (_, error) => {
    if (error) writeText.mockRejectedValue(error);
    const { task } = await open();
    expect(body()).toContain('This app cannot send mail here');
    press('Copy invite link');
    const shown = await screen.findByLabelText('Invite link');
    expect((shown as HTMLTextAreaElement).value).toBe(link);
    expect(writeText).toHaveBeenCalledWith(link);
    expect(mocks.send).not.toHaveBeenCalled();
    expect(taskInvitesOf(task)).toHaveLength(1);
  },
);

it('says so when the whole drive gets shared', async () => {
  const { task } = await open('drive');
  expect(body()).toContain(
    `${email} gets to edit the whole drive “Team offsite”`,
  );
  expect(body()).toContain('Anyone with the link can join');
  expect(body()).toContain('hosting hint');
  expect(body()).not.toContain('the rest of the drive');
  expect(body()).not.toContain('works for one person');
  press('Share the drive and copy link');
  await screen.findByLabelText('Invite link');
  // No server counts who used the link.
  expect(mocks.createLink).toHaveBeenCalledWith({
    write: true,
    maxUsages: undefined,
  });
  expect(taskInvitesOf(task)).toHaveLength(1);
});

it('says the whole drive when the assigned thing is a drive', async () => {
  await open('resource', undefined, undefined, [server.classes.drive]);
  expect(body()).toContain(
    `${email} can open and edit the whole drive “Book the venue”, with everything in it.`,
  );
  expect(body()).not.toContain('the rest of the drive');
});

it('mails an ordinary drive invitation for a whole drive', async () => {
  mocks.account = true;
  const { onDone } = await open('drive');
  press('Share the drive and send invite');
  await waitFor(() => expect(onDone).toHaveBeenCalled());
  expect(mocks.send).toHaveBeenCalledWith(
    expect.objectContaining({ title: 'Team offsite', task: false }),
  );
});

it('keeps you assigned until they accept when reassigning', async () => {
  const { task } = await open('resource', me);
  expect(body()).toContain('You stay assigned until they accept');
  press('Copy invite link');
  await screen.findByLabelText('Invite link');
  expect(taskInvitesOf(task)[0].replaces).toBe(me);
});
