// @vitest-environment jsdom
// @wc-ignore-file
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { ThemeProvider, type DefaultTheme } from 'styled-components';
import { Store, StoreContext } from '@tomic/react';
import {
  AISettingsContextProvider,
  useAISettings,
} from '@components/AI/AISettingsContext';
import { AIProvider } from '@components/AI/aiContstants';
import type { HostedAIStatus } from '@helpers/managed/ai';
import { ProviderPicker } from './ProviderPicker';

const hosted = vi.hoisted(() => ({
  status: undefined as HostedAIStatus | undefined,
}));

// The real settings context: what matters is what a click does to the chat.
vi.mock('@components/AI/useHostedAI', () => ({
  useHostedAI: () => ({ hostedAI: hosted.status, setHostedAI: vi.fn() }),
}));
vi.mock('@helpers/managed/session', () => ({
  hasManagedSession: async () => true,
  onManagedLogout: () => () => {},
  onManagedSessionChanged: () => () => {},
}));
vi.mock('./ModelSelect/ModelSelect', () => ({
  ProviderModelSelector: ({ model }: { model: { id: string } }) => (
    <span data-testid='model'>{model.id}</span>
  ),
}));

const status: HostedAIStatus = {
  enabled: true,
  consent: true,
  paid: false,
  model: 'included/model',
  allowance_micros: 100_000,
  used_micros: 0,
  remaining_micros: 42_000,
  resets_at: 1790812800,
};

let answer: () => Promise<Response>;

beforeEach(() => {
  hosted.status = status;
  answer = async () =>
    Response.json({
      models: [
        { name: 'nomic-embed-text', model: 'nomic-embed-text' },
        { name: 'qwen:test', model: 'qwen:test' },
      ],
    });
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string | URL) =>
      String(url).includes(':11434')
        ? answer()
        : Response.json({ data: { total_credits: 10, total_usage: 1 } }),
    ),
  );
});

afterEach(() => {
  cleanup();
  localStorage.clear();
  vi.unstubAllGlobals();
});

function Effective() {
  const { defaultChatModel, setDefaultChatModel, isProviderAvailable } =
    useAISettings();

  return (
    <>
      <output>
        {`${defaultChatModel.provider}:${defaultChatModel.id} ${isProviderAvailable(defaultChatModel.provider)}`}
      </output>
      <button
        onClick={() =>
          setDefaultChatModel({ id: 'any', provider: AIProvider.Hosted })
        }
      >
        Chat uses atomic.place
      </button>
    </>
  );
}

const effective = () => screen.getByRole('status', { name: '' }).textContent;

const show = () =>
  render(
    <ThemeProvider
      theme={
        {
          colors: { main: '#000', warning: '#f00', bg2: '#ccc' },
          size: () => '1rem',
        } as unknown as DefaultTheme
      }
    >
      <StoreContext.Provider value={new Store({ connect: false })}>
        <AISettingsContextProvider>
          <Effective />
          <ProviderPicker />
        </AISettingsContextProvider>
      </StoreContext.Provider>
    </ThemeProvider>,
  );

const radio = (name: RegExp) =>
  screen.getByRole<HTMLInputElement>('radio', { name });
const probes = () =>
  vi
    .mocked(fetch)
    .mock.calls.filter(([url]) => String(url).includes(':11434/api/tags'))
    .length;

it('uses Ollama after one click, with an installed chat model', async () => {
  show();
  expect(radio(/atomic\.place \(included\)/).checked).toBe(true);
  expect(effective()).toBe('hosted:included/model true');
  expect(probes()).toBe(0);

  fireEvent.click(radio(/Ollama/));
  await waitFor(() => expect(effective()).toBe('ollama:qwen:test true'));
  expect(radio(/Ollama/).checked).toBe(true);
  expect(screen.getByLabelText<HTMLInputElement>('Ollama URL').value).toBe(
    'http://localhost:11434',
  );
  expect(screen.getByTestId('model').textContent).toBe('qwen:test');
  expect(probes()).toBe(1);

  // The chat can switch provider too; the picker follows.
  fireEvent.click(screen.getByText('Chat uses atomic.place'));
  expect(radio(/atomic\.place/).checked).toBe(true);
});

it('keeps Ollama chosen while it cannot be reached, and notices when it starts', async () => {
  const running = answer;
  answer = () => Promise.reject(new TypeError('Failed to fetch'));
  show();
  fireEvent.click(radio(/Ollama/));
  await waitFor(() =>
    expect(screen.getAllByText('Not responding')).not.toHaveLength(0),
  );
  expect(effective()).toBe('ollama: false');

  answer = running;
  fireEvent.focus(window);
  await waitFor(() => expect(effective()).toBe('ollama:qwen:test true'));
});

it('shows OpenRouter as chosen, but chats keep working until it has a key', async () => {
  show();
  fireEvent.click(radio(/OpenRouter/));
  expect(radio(/OpenRouter/).checked).toBe(true);
  expect(effective()).toBe('hosted:included/model true');
  expect(screen.queryByTestId('model')).toBeNull();
  expect(screen.getByText('Login with OpenRouter')).toBeTruthy();

  const key = screen.getByLabelText('OpenRouter API key');
  fireEvent.change(key, { target: { value: 'sk-test' } });
  expect(effective()).toBe('openrouter:~google/gemini-flash-latest true');
  await waitFor(() => expect(screen.getByText(/Credits used/)).toBeTruthy());

  // Emptying the field to paste another key does not close it.
  fireEvent.change(key, { target: { value: '' } });
  expect(radio(/OpenRouter/).checked).toBe(true);
  expect(effective()).toBe('hosted:included/model true');
});

it('switches back to atomic.place, and offers it only with an account', () => {
  localStorage.setItem(
    'atomic.ai.openrouter-api-key',
    JSON.stringify('sk-test'),
  );
  const view = show();
  expect(radio(/OpenRouter/).checked).toBe(true);
  fireEvent.click(radio(/atomic\.place/));
  expect(effective()).toBe('hosted:included/model true');
  expect(screen.queryByLabelText('OpenRouter API key')).toBeNull();
  view.unmount();

  hosted.status = undefined;
  localStorage.clear();
  show();
  expect(screen.queryByRole('radio', { name: /atomic\.place/ })).toBeNull();
  // Nothing set up: the fields to do so, but no model to choose yet.
  expect(screen.getByLabelText('OpenRouter API key')).toBeTruthy();
  expect(screen.queryByTestId('model')).toBeNull();
});
