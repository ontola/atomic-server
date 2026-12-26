// @vitest-environment jsdom
// @wc-ignore-file
import React from 'react';
import { cleanup, render, waitFor } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { useOllamaModels } from '@components/AI/useOllamaModels';
import { ThemeProvider, type DefaultTheme } from 'styled-components';
import { AIProvider } from '@components/AI/aiContstants';
import { OllamaModelSelector } from './OllamaModelSelector';

vi.mock('@tomic/lib', () => ({ pageRequestSignal: () => undefined }));
vi.mock('@tomic/ui/components/Loader', () => ({ LoaderBlock: 'div' }));
vi.mock('@tomic/resource-ui/components/ErrorLook', () => ({
  ErrorLook: 'span',
}));
vi.mock('@components/Tabs', () => ({ TAB_PANEL_HAS_ERROR_CLASS: 'has-error' }));
vi.mock('@components/ComboBox', () => ({
  ComboBox: ({ options }: { options: { label: string }[] }) => (
    <span>{options.map(option => option.label).join()}</span>
  ),
}));
vi.mock('./ModelInfoLayout', () => {
  const ModelInfoLayout = () => null;
  ModelInfoLayout.Empty = 'div';

  return { ModelInfoLayout };
});
vi.mock('@components/LocalNetworkNotice', () => ({
  LocalNetworkNotice: () => null,
}));
const URL = 'http://localhost:11434';
vi.mock('@components/AI/AISettingsContext', () => ({
  useAISettings: () => ({
    ollamaUrl: URL,
    ollamaEndpoint: URL,
    ollamaStatus: useOllamaModels(URL),
  }),
}));

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

function renderSelector(fetchImpl: () => Promise<Response>) {
  vi.stubGlobal('fetch', vi.fn(fetchImpl));

  return render(
    <ThemeProvider
      theme={{ colors: {}, size: () => '1rem' } as unknown as DefaultTheme}
    >
      <OllamaModelSelector
        onSelect={() => undefined}
        selectedModel={{ id: 'qwen:test', provider: AIProvider.Ollama }}
      />
    </ThemeProvider>,
  );
}

const json = (body: unknown, status = 200) =>
  Promise.resolve(
    new Response(JSON.stringify(body), {
      status,
      headers: { 'Content-Type': 'application/json' },
    }),
  );

it('lists the models Ollama answers with', async () => {
  const view = renderSelector(() =>
    json({ models: [{ name: 'qwen:test', model: 'qwen:test' }] }),
  );
  await waitFor(() => expect(view.getByText('qwen:test')).toBeTruthy());
});

it('says so when Ollama has no models yet', async () => {
  const view = renderSelector(() => json({ models: [] }));
  await waitFor(() =>
    expect(view.getByText(/no models installed yet/)).toBeTruthy(),
  );
});

it('shows an error instead of crashing when the answer has no models', async () => {
  const view = renderSelector(() => json({ error: 'unexpected' }));
  await waitFor(() =>
    expect(view.getByRole('alert').textContent).toContain(
      'not with a list of Ollama models',
    ),
  );
});

it('shows an error for an error status', async () => {
  const view = renderSelector(() => json({ error: 'forbidden' }, 403));
  await waitFor(() =>
    expect(view.getByRole('alert').textContent).toContain(
      'not with a list of Ollama models',
    ),
  );
});

it('names OLLAMA_ORIGINS when Ollama cannot be reached', async () => {
  const view = renderSelector(() =>
    Promise.reject(new TypeError('Load failed')),
  );
  await waitFor(() =>
    expect(view.getByRole('alert').textContent).toContain(
      `OLLAMA_ORIGINS="${window.location.protocol}//${window.location.host}"`,
    ),
  );
});
