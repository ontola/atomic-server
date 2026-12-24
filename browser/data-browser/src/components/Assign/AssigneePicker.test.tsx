// @vitest-environment jsdom
// @wc-ignore-file
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { core, Resource, Store, StoreContext } from '@tomic/react';
import { ThemeProvider } from 'styled-components';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { buildTheme } from '../../styling';
import { AssigneePicker } from './AssigneePicker';
import type { InviteTarget } from './useInviteTarget';

const mocks = vi.hoisted(() => ({ people: [] as string[] }));

vi.mock('@tomic/resource-ui/hooks/useAgentOptions', () => ({
  useAgentOptions: () => mocks.people,
}));
vi.mock('@tomic/resource-ui/components/Presence/AgentAvatar', () => ({
  AgentAvatar: () => null,
}));

const email = 'marit@example.com';
const drive = 'https://example.com/drive';
const mira = 'did:ad:agent:mira';

beforeEach(() => {
  mocks.people = [];
});
afterEach(cleanup);

async function open(
  invite: InviteTarget | 'task',
  typed = email,
  person?: string,
) {
  const store = new Store({ serverUrl: 'https://example.com', connect: false });
  store.injectFetch(async () => {
    throw new Error('Unexpected network access');
  });
  vi.spyOn(store, 'getAgent').mockReturnValue({
    subject: 'did:ad:agent:joep',
  } as never);

  const add = async (subject: string, name: string, isA: string[]) => {
    const resource = new Resource(subject);
    resource.setStore(store);
    await resource.set(core.properties.name, name, false);
    await resource.set(core.properties.isA, isA, false);
    resource.loading = false;
    store.addResource(resource);

    return resource;
  };

  const task = await add('https://example.com/task', 'Book the venue', []);

  if (person) {
    await add(mira, person, [core.classes.agent]);
    mocks.people = [mira];
  }

  const target =
    invite === 'task' ? ({ kind: 'resource', target: task } as const) : invite;
  const onPick = vi.fn();
  const onInvite = vi.fn();
  render(
    <StoreContext.Provider value={store}>
      <ThemeProvider theme={buildTheme(false, '#1b50d8')}>
        <AssigneePicker
          subject={task.subject}
          drive={drive}
          invite={target}
          onPick={onPick}
          onInvite={onInvite}
        />
      </ThemeProvider>
    </StoreContext.Provider>,
  );
  const input = screen.getByPlaceholderText(
    'Search people or type an email address',
  );
  fireEvent.change(input, { target: { value: typed } });

  return { input, target, onPick, onInvite };
}

it('offers to invite a typed address, by click or Enter', async () => {
  const { input, target, onPick, onInvite } = await open('task');
  fireEvent.click(screen.getByRole('button', { name: `Invite ${email}` }));
  fireEvent.keyDown(input, { key: 'Enter' });
  expect(onInvite.mock.calls).toEqual([
    [email, target],
    [email, target],
  ]);
  expect(onPick).not.toHaveBeenCalled();
});

it('offers nothing for text that is no address', async () => {
  const { input, onInvite } = await open('task', 'marit@');
  expect(screen.queryByTestId('assign-invite-row')).toBeNull();
  fireEvent.keyDown(input, { key: 'Enter' });
  expect(onInvite).not.toHaveBeenCalled();
});

it('lists people before the invite, and Enter does not assign a near match', async () => {
  const { input, onPick, onInvite } = await open('task', email, 'Marit Bos');
  expect(
    screen.getAllByRole('button').map(button => button.textContent),
  ).toEqual(['Marit Bos', `Invite ${email}`]);
  fireEvent.keyDown(input, { key: 'Enter' });
  expect(onPick).not.toHaveBeenCalled();
  expect(onInvite).toHaveBeenCalledOnce();
});

it('Enter picks the person who goes by the address', async () => {
  const { input, onPick, onInvite } = await open('task', email, email);
  fireEvent.keyDown(input, { key: 'Enter' });
  expect(onPick).toHaveBeenCalledExactlyOnceWith(mira);
  expect(onInvite).not.toHaveBeenCalled();
});

it.each([
  ['part', 'one comment or checklist item. Share the page with them first'],
  ['read-only', 'because you may not edit this'],
  ['personal', 'It would share your AI chats, notifications'],
] as const)('explains why it cannot invite: %s', async (reason, text) => {
  const { input, onInvite } = await open({ kind: 'blocked', reason });
  expect(document.body.textContent).toContain(text);
  expect(screen.queryByTestId('assign-invite-row')).toBeNull();
  fireEvent.keyDown(input, { key: 'Enter' });
  expect(onInvite).not.toHaveBeenCalled();
});
