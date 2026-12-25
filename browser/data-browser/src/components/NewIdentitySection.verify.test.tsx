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

const m = vi.hoisted(() => ({
  setAgent: vi.fn(),
  setDrive: vi.fn(),
  navigate: vi.fn(),
  save: vi.fn(async (_secret?: string) => undefined),
  store: {
    current: undefined as unknown,
    getAgent: () => m.store.current,
    setAgent: (agent: unknown) => {
      m.store.current = agent;
    },
    getServerUrl: () => 'https://app.example',
    createDrive: async () => ({ subject: 'did:ad:newdrive' }),
  },
}));

vi.mock('@tomic/react', async original => ({
  ...(await original<typeof import('@tomic/react')>()),
  useStore: () => m.store,
}));
vi.mock('../helpers/AppSettings', () => ({
  useSettings: () => ({ setAgent: m.setAgent, setDrive: m.setDrive }),
}));
vi.mock('../hooks/useNavigateWithTransition', () => ({
  useNavigateWithTransition: () => m.navigate,
}));
vi.mock('../helpers/navigation', () => ({
  constructOpenURL: (s: string) => s,
}));
vi.mock('../helpers/managed/cloudSync', () => ({
  getManagedPortalUrl: () => undefined,
}));
vi.mock('../helpers/originNode', () => ({ isOriginWithoutNode: () => false }));
vi.mock('../helpers/privateDrive', () => ({
  fetchPrivateDriveSubject: async () => 'did:ad:home',
}));
vi.mock('../helpers/agentStorage', () => ({ saveAgentToIDB: m.save }));
vi.mock('../helpers/startLocalIdentity', () => ({
  saveAgentResource: async () => ({}),
}));
vi.mock('../helpers/driveData', () => ({ reopenRestoredDrive: vi.fn() }));
vi.mock('../helpers/managed', () => ({ PRODUCT_NAME: 'Atomic' }));
vi.mock('../helpers/bringAlong', () => ({
  prepareIdentitySwitch: async () => 'left',
  applyBroughtAlong: vi.fn(),
}));
vi.mock('./ProfileForm', () => ({
  ProfileForm: ({ onSave }: { onSave: (v: { name: string }) => void }) => (
    <button onClick={() => onSave({ name: 'Ann' })}>save profile</button>
  ),
}));
vi.mock('./SecretCodeBlock', () => ({
  SecretCodeBlock: (p: { content: string; onCopy: () => void }) => (
    <button onClick={p.onCopy} data-testid='secret' value={p.content}>
      copy
    </button>
  ),
}));

import { NewIdentitySection } from './NewIdentitySection';

async function makeKeys() {
  const { privateKey } = await Agent.generateKeyPair();
  const subject = agentSubject(
    await new JSCryptoProvider(privateKey).getPublicKey(),
  );

  return { privateKey, agentSubject: subject };
}

const settle = () => act(() => new Promise(done => setTimeout(done, 20)));

async function paste(text: string) {
  fireEvent.input(screen.getByLabelText('Enter your Agent Secret'), {
    target: { value: text },
    inputType: 'insertText',
  });
  await settle();
}

const onDone = vi.fn();

/** Signs up as far as the verify step; returns the secret that was shown. */
async function toVerifyStep(): Promise<string> {
  render(
    <ThemeProvider theme={buildTheme(false, '#336699', false)}>
      <NewIdentitySection
        autoStart
        verifySecret
        onDone={onDone}
        presetKeys={await makeKeys()}
      />
    </ThemeProvider>,
  );
  await settle();
  fireEvent.click(screen.getByText('save profile'));
  await settle();
  const shown = screen.getByTestId<HTMLButtonElement>('secret');
  const secret = shown.value;
  fireEvent.click(shown);
  fireEvent.click(screen.getByText(/sign me out to verify/));
  await settle();
  // Everything after this is what the check itself does.
  m.save.mockClear();
  m.setAgent.mockClear();
  m.setDrive.mockClear();

  return secret;
}

beforeEach(() => vi.clearAllMocks());
afterEach(cleanup);

it('refuses a valid key of another agent, saves nothing, and takes the right one after', async () => {
  const secret = await toVerifyStep();
  const other = await makeKeys();

  await paste(Agent.buildSecret(other.privateKey, other.agentSubject));

  expect(screen.getByRole('alert').textContent).toMatch(/different agent/);
  expect(m.save).not.toHaveBeenCalled();
  expect(m.setAgent).not.toHaveBeenCalled();
  expect(m.setDrive).not.toHaveBeenCalled();
  expect(m.navigate).not.toHaveBeenCalled();
  expect(onDone).not.toHaveBeenCalled();

  await paste(secret);

  expect(m.save).toHaveBeenCalledWith(secret);
  expect(m.setAgent).toHaveBeenCalledTimes(1);
  expect(m.setDrive).toHaveBeenCalledWith('did:ad:home');
  expect(onDone).toHaveBeenCalledTimes(1);
});

it('takes the right key as people paste it, and stores the one it made', async () => {
  const secret = await toVerifyStep();

  await paste(`"${secret}"`);

  expect(m.save).toHaveBeenCalledWith(secret);
  expect(onDone).toHaveBeenCalledTimes(1);
});

it('says so when a pasted text is not a secret', async () => {
  await toVerifyStep();

  fireEvent.paste(screen.getByLabelText('Enter your Agent Secret'), {
    clipboardData: { getData: () => 'my password' },
  });
  await settle();

  expect(screen.getByRole('alert').textContent).toMatch(/invalid/);
  expect(m.save).not.toHaveBeenCalled();
});

it('does not call the key invalid when saving it fails', async () => {
  const secret = await toVerifyStep();
  m.save.mockRejectedValueOnce(new Error('Storage is full'));

  await paste(secret);

  expect(screen.getByRole('alert').textContent).toBe('Storage is full');
  expect(onDone).not.toHaveBeenCalled();
});
