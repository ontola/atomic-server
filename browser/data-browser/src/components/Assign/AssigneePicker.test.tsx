// @vitest-environment jsdom
// @wc-ignore-file
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
} from '@testing-library/react';
import {
  core,
  dataBrowser,
  Resource,
  server,
  Store,
  StoreContext,
  taskSchema,
} from '@tomic/react';
import { ThemeProvider } from 'styled-components';
import { useState } from 'react';
import { afterEach, expect, it, vi } from 'vitest';
import { buildTheme } from '../../styling';
import { AssigneePicker } from './AssigneePicker';
import type { InviteTarget } from './useInviteTarget';

vi.mock('@tomic/resource-ui/components/Presence/AgentAvatar', () => ({
  AgentAvatar: () => null,
}));

const email = 'marit@example.com';
const drive = 'https://example.com/drive';
const me = 'did:ad:agent:joep';
const stranger = `did:ad:agent:${'A'.repeat(43)}`;
const crowd = ['Ada', 'Bo', 'Cas', 'Dirk', 'Eva', 'Fay', 'Gijs'];

afterEach(cleanup);

async function open({
  people = [],
  names = {},
  assigned = [],
  loading = [],
  apps = [],
  invite = 'task',
  replace = me,
}: {
  people?: string[];
  /** For someone who does not go by their id. */
  names?: Record<string, string>;
  assigned?: string[];
  /** Members whose profile is not here yet. */
  loading?: string[];
  /** Members that are the identity of an app. */
  apps?: string[];
  invite?: InviteTarget | 'task';
  /** `null` to assign instead of reassign. */
  replace?: string | null;
} = {}) {
  const store = new Store({ serverUrl: 'https://example.com', connect: false });
  store.injectFetch(async () => {
    throw new Error('Unexpected network access');
  });
  vi.spyOn(store, 'getAgent').mockReturnValue({ subject: me } as never);

  const add = async (
    subject: string,
    name: string,
    isA: string[],
    more: Record<string, string[]> = {},
  ) => {
    const resource = new Resource(subject);
    resource.setStore(store);
    await resource.set(core.properties.name, name, false);
    await resource.set(core.properties.isA, isA, false);
    for (const [property, value] of Object.entries(more))
      await resource.set(property, value, false);
    resource.loading = loading.includes(name);
    store.addResource(resource);

    return resource;
  };

  const id = (name: string) => `did:ad:agent:${name}`;
  const agent = [core.classes.agent];
  await add(me, 'Joep', agent);
  for (const name of people) await add(id(name), names[name] ?? name, agent);
  for (const name of apps)
    await add(id(name), name, agent, {
      [dataBrowser.properties.resources]: [drive],
    });
  await add(drive, 'Team', [server.classes.drive], {
    [core.properties.write]: [me, ...people.map(id), ...apps.map(id)],
  });
  const task = await add('https://example.com/task', 'Book the venue', [], {
    [taskSchema.properties.assignees]: assigned.map(id),
  });

  const target =
    invite === 'task' ? ({ kind: 'resource', target: task } as const) : invite;
  const onPick = vi.fn();
  const onInvite = vi.fn();

  function Host() {
    const [elsewhere, setElsewhere] = useState(false);

    return (
      <>
        <AssigneePicker
          subject={task.subject}
          drive={drive}
          replace={replace ?? undefined}
          invite={target}
          elsewhere={elsewhere}
          onElsewhere={() => setElsewhere(true)}
          onPick={onPick}
          onInvite={onInvite}
        />
        {elsewhere && <button onClick={() => setElsewhere(false)}>Back</button>}
      </>
    );
  }

  render(
    <StoreContext.Provider value={store}>
      <ThemeProvider theme={buildTheme(false, '#1b50d8')}>
        <Host />
      </ThemeProvider>
    </StoreContext.Provider>,
  );

  const settle = (name: string) =>
    act(async () => {
      const resource = store.getResourceLoading(id(name));
      resource.loading = false;
      store.addResource(resource, { skipCommitCompare: true });
    });

  return { target, onPick, onInvite, id, settle };
}

const search = () => screen.queryByRole('searchbox');
const field = () =>
  screen.queryByLabelText<HTMLInputElement>('Email address or Atomic ID');
const buttons = () =>
  screen.getAllByRole('button').map(button => button.textContent);
const type = (input: HTMLElement | null, value: string) =>
  fireEvent.change(input!, { target: { value } });
const paste = (input: HTMLElement | null, value: string) =>
  fireEvent.paste(input!, { clipboardData: { getData: () => value } });

it('just shows one other person, without a search field', async () => {
  const { onPick, id } = await open({ people: ['Marit'] });
  expect(buttons()).toEqual(['Marit', 'Invite someone else']);
  expect(search()).toBeNull();
  expect(screen.queryByRole('heading')).toBeNull();
  const person = screen.getByTestId('reassign-person');
  expect(document.activeElement).toBe(person);
  fireEvent.keyDown(person, { key: 'ArrowDown' });
  expect(document.activeElement?.textContent).toBe('Invite someone else');
  fireEvent.click(person);
  expect(onPick).toHaveBeenCalledExactlyOnceWith(id('Marit'));
});

it('lists all six people, and searches from seven', async () => {
  await open({ people: crowd.slice(0, 6) });
  expect(buttons()).toEqual([...crowd.slice(0, 6), 'Invite someone else']);
  expect(search()).toBeNull();
  cleanup();

  await open({ people: crowd });
  expect(document.activeElement).toBe(search());
  expect(screen.getByText('In this drive')).toBeTruthy();
  expect(buttons()).toEqual([...crowd.slice(0, 5), 'Invite someone else']);
  type(search(), 'gij');
  expect(buttons()).toEqual(['Gijs', 'Invite someone else']);
});

it('counts you when assigning, but nobody who is assigned already', async () => {
  await open({ people: crowd.slice(0, 6), replace: null });
  expect(search()).not.toBeNull();
  cleanup();
  await open({
    people: crowd.slice(0, 6),
    assigned: ['Ada'],
    replace: null,
  });
  expect(search()).toBeNull();
  expect(buttons()).toEqual([
    'Joep',
    ...crowd.slice(1, 6),
    'Invite someone else',
  ]);
});

it('asks for an address at once when there is nobody to choose', async () => {
  await open();
  expect(document.activeElement).toBe(field());
  expect(buttons()).toEqual(['Next']);
});

it('settles on a layout only once the people are loaded', async () => {
  const { settle } = await open({ apps: ['Bot'], loading: ['Bot'] });
  expect(screen.getByRole('status')).toBeTruthy();
  expect(field()).toBeNull();
  await settle('Bot');
  expect(field()).not.toBeNull();
  cleanup();

  const more = await open({ people: crowd, loading: ['Gijs'] });
  expect(screen.getByRole('status')).toBeTruthy();
  await more.settle('Gijs');
  expect(document.activeElement).toBe(search());
});

it('invites someone else by address, and goes back to the people', async () => {
  const { target, onInvite } = await open({ people: ['Marit'] });
  fireEvent.click(screen.getByText('Invite someone else'));
  expect(document.activeElement).toBe(field());
  const next = () =>
    screen.getByRole<HTMLButtonElement>('button', { name: 'Next' });
  type(field(), 'marit@');
  expect(next().disabled).toBe(true);
  type(field(), ` ${email} `);
  expect(onInvite).not.toHaveBeenCalled();
  fireEvent.click(next());
  expect(onInvite).toHaveBeenCalledExactlyOnceWith(email, target);
  fireEvent.click(screen.getByText('Back'));
  expect(document.activeElement?.textContent).toBe('Marit');
});

it('assigns a pasted or typed Atomic ID', async () => {
  const { onPick, onInvite } = await open();
  type(field(), stranger);
  fireEvent.click(screen.getByRole('button', { name: 'Next' }));
  paste(field(), stranger);
  expect(onPick.mock.calls).toEqual([[stranger], [stranger]]);
  expect(onInvite).not.toHaveBeenCalled();
});

it.each([
  ['part', 'one comment or checklist item. Share the page with them first'],
  ['read-only', 'because you may not edit this'],
  ['personal', 'It would share your AI chats, notifications'],
] as const)(
  'takes only an Atomic ID where it cannot invite: %s',
  async (reason, text) => {
    const { onPick, onInvite } = await open({
      invite: { kind: 'blocked', reason },
    });
    expect(document.body.textContent).not.toContain(text);
    type(field(), email);
    expect(document.body.textContent).toContain(text);
    fireEvent.submit(field()!.form!);
    expect(onInvite).not.toHaveBeenCalled();
    paste(field(), stranger);
    expect(onPick).toHaveBeenCalledExactlyOnceWith(stranger);
  },
);

it('offers to invite an address typed in the search field', async () => {
  const { target, onPick, onInvite } = await open({ people: crowd });
  type(search(), 'marit@');
  expect(screen.queryByTestId('assign-invite-row')).toBeNull();
  fireEvent.keyDown(search()!, { key: 'Enter' });
  expect(onInvite).not.toHaveBeenCalled();
  type(search(), email);
  expect(buttons()).toEqual([`Invite ${email}`]);
  fireEvent.click(screen.getByTestId('assign-invite-row'));
  fireEvent.keyDown(search()!, { key: 'Enter' });
  expect(onInvite.mock.calls).toEqual([
    [email, target],
    [email, target],
  ]);
  expect(onPick).not.toHaveBeenCalled();
});

it('Enter in the search field picks the person who goes by the address', async () => {
  const { onPick, onInvite, id } = await open({ people: [...crowd, email] });
  type(search(), email);
  expect(buttons()).toEqual([email, `Invite ${email}`]);
  fireEvent.keyDown(search()!, { key: 'Enter' });
  expect(onPick).toHaveBeenCalledExactlyOnceWith(id(email));
  expect(onInvite).not.toHaveBeenCalled();
});

it('Enter does not assign someone who only resembles the address', async () => {
  const { onPick, onInvite } = await open({
    people: [...crowd, email],
    names: { [email]: 'Marit Bos' },
  });
  type(search(), email);
  expect(buttons()).toEqual(['Marit Bos', `Invite ${email}`]);
  fireEvent.keyDown(search()!, { key: 'Enter' });
  expect(onPick).not.toHaveBeenCalled();
  expect(onInvite).toHaveBeenCalledOnce();
});
