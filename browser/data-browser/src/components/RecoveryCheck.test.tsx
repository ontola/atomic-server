// @vitest-environment jsdom
// @wc-ignore-file
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
} from '@testing-library/react';
import { ThemeProvider } from 'styled-components';
import { Agent, JSCryptoProvider, agentSubject } from '@tomic/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { buildTheme } from '../styling';
import { RecoveryCheck } from './RecoveryCheck';

const saveAgentToIDB = vi.hoisted(() => vi.fn());
vi.mock('../helpers/agentStorage', () => ({ saveAgentToIDB }));

async function makeAgent(subject?: string) {
  const { privateKey } = await Agent.generateKeyPair();
  const provider = new JSCryptoProvider(privateKey);
  const own = agentSubject(await provider.getPublicKey());

  return {
    agent: new Agent(provider, subject ?? own),
    secret: Agent.buildSecret(privateKey, own),
    privateKey,
  };
}

const show = (agent: Agent) =>
  render(
    <ThemeProvider theme={buildTheme(false, '#336699', false)}>
      <RecoveryCheck agent={agent} />
    </ThemeProvider>,
  );

async function check(text: string) {
  if (!screen.queryByLabelText('Agent secret')) {
    fireEvent.click(screen.getByText('Check recovery'));
  }

  fireEvent.paste(screen.getByLabelText('Agent secret'), {
    clipboardData: { getData: () => text },
  });
  await act(() => new Promise(done => setTimeout(done, 20)));
}

const today = new Date().toLocaleDateString();

beforeEach(() => {
  localStorage.clear();
  sessionStorage.clear();
});
afterEach(cleanup);

it('passes the saved secret, keeps only the date, and shows it after a reload', async () => {
  const { agent, secret, privateKey } = await makeAgent();
  const view = show(agent);

  await check(secret);

  expect(screen.queryByRole('alert')).toBeNull();
  expect(screen.queryByLabelText('Agent secret')).toBeNull();
  expect(screen.getByText(/Last checked/).textContent).toContain(today);

  const stored = JSON.stringify([{ ...localStorage }, { ...sessionStorage }]);
  expect(stored).not.toContain(secret);
  expect(stored).not.toContain(privateKey);
  expect(saveAgentToIDB).not.toHaveBeenCalled();

  view.unmount();
  show(agent);
  expect(screen.getByText(/Last checked/).textContent).toContain(today);
});

it('refuses another agent, then takes the right secret', async () => {
  const { agent, secret } = await makeAgent();
  show(agent);

  await check((await makeAgent()).secret);
  expect(screen.getByRole('alert').textContent).toMatch(/different account/);
  expect(screen.queryByText(/Last checked/)).toBeNull();
  expect(localStorage.length).toBe(0);

  await check(secret);
  expect(screen.getByText(/Last checked/)).toBeTruthy();
});

it('says so when the text is not a secret', async () => {
  show((await makeAgent()).agent);
  await check('my password');
  expect(screen.getByRole('alert').textContent).toMatch(/does not look like/);
});

it('checks the key itself for an agent with an old address', async () => {
  const { agent, secret } = await makeAgent('https://example.com/agents/ann');
  show(agent);
  await check(secret);
  expect(screen.getByText(/Last checked/)).toBeTruthy();
});

it('does not show one agent the date of another', async () => {
  const first = await makeAgent();
  const view = show(first.agent);
  await check(first.secret);
  view.unmount();

  show((await makeAgent()).agent);
  expect(screen.queryByText(/Last checked/)).toBeNull();
});
