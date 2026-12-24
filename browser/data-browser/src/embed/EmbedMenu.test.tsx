// @vitest-environment jsdom
// @wc-ignore-file
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { act, cleanup, render } from '@testing-library/react';
import toast from 'react-hot-toast';
import {
  subscribeAssignDialog,
  whileAssignSaving,
} from '../components/Assign/assignDialogState';
import { EmbedMenu } from './EmbedMenu';

const state = vi.hoisted(() => ({
  agent: { subject: 'did:ad:agent:me' } as { subject: string } | undefined,
}));

const store = {
  getAgent: () => state.agent,
  getResourceLoading: () => ({ get: () => 'did:ad:drive' }),
};

vi.mock('@tomic/react', async importOriginal => ({
  ...(await importOriginal<typeof import('@tomic/react')>()),
  useStore: () => store,
}));
vi.mock('../components/ResourceContextMenu', () => ({
  ResourceContextMenu: () => <p>the menu</p>,
}));

const heard: string[] = [];
const requests: unknown[] = [];
let unsubscribe = () => {};
let showing = 0;

/** The dialog the host opens for a request. */
const dialog = () => document.querySelector('dialog');

beforeEach(() => {
  vi.useFakeTimers();
  state.agent = { subject: 'did:ad:agent:me' };
  window.AtomicFlutter = {
    postMessage: message => heard.push(JSON.parse(message).state),
  };
  unsubscribe = subscribeAssignDialog(request => {
    requests.push(request);
    document.body.append(document.createElement('dialog'));
    dialog()!.setAttribute('open', '');
  });
});

afterEach(() => {
  cleanup();
  unsubscribe();
  dialog()?.remove();
  toast.remove();
  heard.length = requests.length = 0;
  vi.useRealTimers();
});

const pass = (ms: number) => act(() => vi.advanceTimersByTime(ms));

const reassign = () =>
  render(
    <EmbedMenu
      subject='did:ad:task'
      id={`reassign-${++showing}`}
      anchor={{ x: 0, y: 0 }}
      reassign
    />,
  );

it('opens only the Reassign dialog and closes with it', () => {
  const { container } = reassign();

  pass(100);
  expect(requests).toEqual([
    {
      subject: 'did:ad:task',
      replace: 'did:ad:agent:me',
      drive: 'did:ad:drive',
    },
  ]);
  expect(container.textContent).toBe('');
  expect(heard).toEqual(['open']);

  pass(5000);
  expect(heard).toEqual(['open']);

  dialog()!.remove();
  pass(500);
  expect(heard).toEqual(['open', 'closed']);
});

it('stays until a slow save has ended', async () => {
  reassign();
  pass(100);
  let saved = () => {};
  const save = whileAssignSaving(
    () => new Promise<void>(resolve => (saved = resolve)),
  );
  dialog()!.remove();
  pass(5000);
  expect(heard).toEqual(['open']);

  saved();
  await save;
  pass(500);
  expect(heard).toEqual(['open', 'closed']);
});

it('stays while it says why the task was not reassigned', () => {
  reassign();
  pass(100);
  dialog()!.remove();
  act(() => void toast.error('This task is no longer assigned to you.'));
  pass(2000);
  expect(heard).toEqual(['open']);
  act(() => toast.dismiss());
  pass(500);
  expect(heard).toEqual(['open', 'closed']);
});

it('closes at once without an identity', () => {
  state.agent = undefined;
  reassign();
  pass(10);
  expect(requests).toEqual([]);
  expect(heard).toEqual(['closed']);
});

it('says nothing when no dialog opens, so the app closes the overlay', () => {
  unsubscribe();
  reassign();
  pass(20000);
  expect(heard).toEqual([]);
});
