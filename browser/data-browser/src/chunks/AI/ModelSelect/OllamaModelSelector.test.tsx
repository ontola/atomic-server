// @vitest-environment jsdom
// @wc-ignore-file
import React from 'react';
import { cleanup, render, waitFor } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { ThemeProvider, type DefaultTheme } from 'styled-components';
import { AIProvider } from '@components/AI/aiContstants';

vi.mock('@tomic/lib', () => ({ pageRequestSignal: () => undefined }));
vi.mock('@tomic/ui/components/Row', () => ({ Column: 'div' }));
vi.mock('@tomic/ui/components/Loader', () => ({ LoaderBlock: 'div' }));
vi.mock('@tomic/resource-ui/components/ErrorLook', () => ({
  ErrorLook: 'span',
}));
vi.mock('@components/Tabs', () => ({ TAB_PANEL_HAS_ERROR_CLASS: 'has-error' }));
vi.mock('@components/ComboBox', () => ({ ComboBox: () => null }));
vi.mock('./ModelInfoLayout', () => {
  const ModelInfoLayout = () => null;
  ModelInfoLayout.Empty = 'div';

  return { ModelInfoLayout };
});
vi.mock('@components/AI/AISettingsContext', () => ({
  useAISettings: () => ({
    ollamaEndpoint: 'http://localhost:11434',
    isProviderAvailable: () => true,
  }),
}));

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.resetModules();
});

async function renderSelector(fetchImpl: () => Promise<Response>) {
  vi.stubGlobal('fetch', vi.fn(fetchImpl));
  vi.spyOn(console, 'error').mockImplementation(() => undefined);
  // A fresh module per test: the selector caches the last model list.
  const { OllamaModelSelector } = await import('./OllamaModelSelector');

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
  const view = await renderSelector(() =>
    json({ models: [{ name: 'qwen:test', model: 'qwen:test' }] }),
  );
  await waitFor(() => expect(view.getByText('1 Models')).toBeTruthy());
});

it('shows an error instead of crashing when the answer has no models', async () => {
  const view = await renderSelector(() => json({ error: 'unexpected' }));
  await waitFor(() =>
    expect(view.getByRole('alert').textContent).toContain(
      'not with a list of Ollama models',
    ),
  );
});

it('shows an error for an error status', async () => {
  const view = await renderSelector(() => json({ error: 'forbidden' }, 403));
  await waitFor(() =>
    expect(view.getByRole('alert').textContent).toContain(
      'not with a list of Ollama models',
    ),
  );
});

it('names OLLAMA_ORIGINS when Ollama cannot be reached', async () => {
  const view = await renderSelector(() =>
    Promise.reject(new TypeError('Load failed')),
  );
  await waitFor(() =>
    expect(view.getByRole('alert').textContent).toContain(
      `OLLAMA_ORIGINS="${window.location.protocol}//${window.location.host}"`,
    ),
  );
});
