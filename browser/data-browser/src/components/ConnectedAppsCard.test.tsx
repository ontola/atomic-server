// @vitest-environment jsdom
// @wc-ignore-file
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from '@testing-library/react';
import type { RevokeAgentReport } from '@tomic/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { buildTheme, ThemeProvider } from '../../../resource-ui/test/providers';

const SERVER = 'https://example.com';
const PLACE = { subject: 'atomic:place', server: SERVER };

const lib = vi.hoisted(() => ({ revokeAgent: vi.fn(), grantsTo: vi.fn() }));
const list = vi.hoisted(() => ({
  listConnectedApps: vi.fn(),
  forgetConnectedApp: vi.fn(),
}));
const store = vi.hoisted(() => ({
  serverConnected: true,
  getServerUrl: () => 'https://example.com',
  fetchResourceFromServer: async () => ({ get: () => 'Meter script' }),
}));

vi.mock('@tomic/react', async original => ({
  ...(await original<object>()),
  ...lib,
  useStore: () => store,
  useResource: () => ({ title: 'Meterstanden' }),
}));
vi.mock('../helpers/connectedApps', async original => ({
  ...(await original<object>()),
  ...list,
}));
vi.mock('./CreateKeyDialog', () => ({ CreateKeyDialog: () => null }));

const { ConnectedAppsCard } = await import('./ConnectedAppsCard');

const report = (over: Partial<RevokeAgentReport> = {}): RevokeAgentReport => ({
  revoked: [],
  failed: [],
  unreachable: [],
  unlocated: [],
  complete: true,
  ...over,
});

async function show(places = [PLACE]) {
  list.listConnectedApps.mockResolvedValue([
    { subject: 'atomic:agent:key', places },
  ]);
  render(
    <ThemeProvider theme={buildTheme()}>
      <ConnectedAppsCard home='atomic:home' />
    </ThemeProvider>,
  );
  await screen.findByText('Meter script');
}

const revoke = () => fireEvent.click(screen.getByText('Revoke'));

beforeEach(() => {
  store.serverConnected = true;
  lib.grantsTo.mockReset().mockResolvedValue([]);
  lib.revokeAgent.mockReset().mockResolvedValue(report());
  list.forgetConnectedApp.mockReset().mockResolvedValue(undefined);
});
afterEach(cleanup);

it('removes the row once the server of its place confirmed', async () => {
  await show();
  revoke();

  await waitFor(() => expect(list.forgetConnectedApp).toHaveBeenCalledOnce());
  expect(lib.revokeAgent).toHaveBeenCalledWith(store, 'atomic:agent:key', {
    known: [PLACE],
    servers: [SERVER],
  });
});

it.each([
  [
    { unreachable: [SERVER], failed: [{ subject: 'x', reason: 'raw' }] },
    'No answer from example.com',
  ],
  [
    {
      failed: [
        { subject: 'x', reason: 'raw', elsewhere: 'https://other.example' },
      ],
    },
    'on other.example. Open that drive and revoke again.',
  ],
  [
    { failed: [{ subject: 'x', reason: 'refused' }] },
    'Meterstanden: this may still have access. refused',
  ],
  [{}, 'more than one search could show'],
])('keeps the row and says why: %o', async (over, message) => {
  lib.revokeAgent.mockResolvedValue(report({ ...over, complete: false }));
  await show();
  revoke();

  expect((await screen.findByRole('alert')).textContent).toContain(message);
  expect(list.forgetConnectedApp).not.toHaveBeenCalled();
});

it.each([
  ['a server that does not answer', { unreachable: [SERVER] }],
  ['a failure', { failed: [{ subject: 'x', reason: 'refused' }] }],
])('offers to remove the row, with a warning, after %s', async (_, over) => {
  lib.revokeAgent.mockResolvedValue(report({ ...over, complete: false }));
  await show();
  revoke();

  const remove = await screen.findByText('Remove from list');
  expect(screen.getByRole('alert').textContent).toContain(
    'That does not take away any access, so it may still work.',
  );
  expect(list.forgetConnectedApp).not.toHaveBeenCalled();
  fireEvent.click(remove);
  await waitFor(() => expect(list.forgetConnectedApp).toHaveBeenCalledOnce());
});

it.each([
  ['no place was recorded', [], report({ revoked: ['x'] })],
  [
    'a recorded place was not found',
    [PLACE],
    report({ revoked: ['x'], unlocated: ['y'], complete: false }),
  ],
])('says what was revoked and keeps the row: %s', async (_, places, result) => {
  lib.revokeAgent.mockResolvedValue(result);
  await show(places);
  revoke();

  const remove = await screen.findByText('Remove from list');
  const text = screen.getByRole('alert').textContent;
  expect(text).toContain('Access revoked: Meterstanden');
  expect(text).toContain('Other servers were not checked');
  expect(text?.includes('Not found: Meterstanden')).toBe(places.length > 0);
  expect(screen.queryByText(/No access (was )?found/)).toBeNull();
  expect(list.forgetConnectedApp).not.toHaveBeenCalled();
  fireEvent.click(remove);
  await waitFor(() => expect(list.forgetConnectedApp).toHaveBeenCalledOnce());
});

it.each([
  ['nothing recorded and nothing found', [], report()],
  [
    'a recorded place was not found',
    [PLACE],
    report({ unlocated: ['x'], complete: false }),
  ],
])('leaves removing the row to the person: %s', async (_, places, result) => {
  lib.revokeAgent.mockResolvedValue(result);
  await show(places);
  revoke();

  const remove = await screen.findByText('Remove from list');
  expect(screen.getByRole('alert').textContent).toContain(
    'It may still work on another server.',
  );
  expect(list.forgetConnectedApp).not.toHaveBeenCalled();
  fireEvent.click(remove);
  await waitFor(() => expect(list.forgetConnectedApp).toHaveBeenCalledOnce());
});

it('does not say there is no access when it could not check', async () => {
  lib.grantsTo.mockRejectedValue(new Error('down'));
  await show();
  await screen.findByText('Could not check what this has access to');
  cleanup();

  // Offline, a search of this device alone finds nothing without an error.
  lib.grantsTo.mockResolvedValue([]);
  store.serverConnected = false;
  await show();
  await screen.findByText('Could not check what this has access to');
});

it('names a place on another server', async () => {
  await show([{ subject: 'x', server: 'https://other.example' }]);
  await screen.findByText(/Meterstanden · other\.example/);
});
