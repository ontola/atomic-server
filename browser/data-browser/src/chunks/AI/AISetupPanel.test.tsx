// @vitest-environment jsdom
// @wc-ignore-file
import React from 'react';
import { cleanup, fireEvent, render, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { ThemeProvider, type DefaultTheme } from 'styled-components';
import { AISetupPanel } from './AISetupPanel';
import type { HostedAIStatus } from '@helpers/managed/ai';

const hosted = vi.hoisted(() => ({
  status: undefined as HostedAIStatus | undefined,
  enable: vi.fn(),
  managed: false,
  configured: [] as string[],
  provider: 'openrouter',
}));

beforeEach(() => {
  hosted.status = undefined;
  hosted.managed = false;
  hosted.configured = [];
  hosted.provider = 'openrouter';
  hosted.enable.mockReset();
});

vi.mock('@helpers/managed/api', () => ({
  hasManagedApi: () => hosted.managed,
}));
vi.mock('./ProviderPicker', () => ({
  ProviderPicker: ({ onPick }: { onPick: (provider: string) => void }) => (
    <button onClick={() => onPick('openrouter')}>Pick OpenRouter</button>
  ),
}));

vi.mock('@tomic/resource-ui/components/Dialog/index', () => ({
  useDialog: ({ onCancel }: { onCancel: () => void }) => [
    { onCancel },
    () => {},
  ],
  Dialog: ({
    children,
    onCancel,
  }: React.PropsWithChildren<{ onCancel: () => void }>) => (
    <div role='dialog'>
      <button onClick={onCancel}>Dismiss</button>
      {children}
    </div>
  ),
  DialogTitle: ({ children }: React.PropsWithChildren) => <div>{children}</div>,
  DialogContent: ({ children }: React.PropsWithChildren) => (
    <div>{children}</div>
  ),
  DialogActions: ({ children }: React.PropsWithChildren) => (
    <div>{children}</div>
  ),
}));
vi.mock('@components/AI/AISettingsContext', () => ({
  useAISettings: () => ({
    hostedAI: hosted.status,
    enableIncludedAI: hosted.enable,
    configuredProviders: hosted.configured,
    isProviderAvailable: (provider: string) =>
      hosted.configured.includes(provider),
    defaultChatModel: { id: 'test', provider: hosted.provider },
  }),
}));
vi.mock('@tomic/ui/components/Button', () => ({
  Button: (props: React.ButtonHTMLAttributes<HTMLButtonElement>) => (
    <button {...props} />
  ),
}));
afterEach(() => {
  cleanup();
  localStorage.clear();
  sessionStorage.clear();
});

it('reopens a dismissed setup when chat requests it again', () => {
  const panel = (requestId: number) => (
    <ThemeProvider theme={{ colors: {} } as DefaultTheme}>
      <AISetupPanel requestId={requestId} />
    </ThemeProvider>
  );
  const view = render(panel(0));
  fireEvent.click(view.getByText('Dismiss'));
  expect(view.queryByRole('dialog')).toBeNull();
  view.rerender(panel(1));
  expect(view.queryByRole('dialog')).not.toBeNull();
  fireEvent.click(view.getByText('Dismiss'));
  view.rerender(panel(2));
  expect(view.queryByRole('dialog')).not.toBeNull();
});

it('asks for consent on the first use of atomic.place and keeps a failed start retryable', async () => {
  hosted.status = {
    enabled: true,
    consent: false,
    paid: false,
    model: 'google/gemini-2.5-flash',
    allowance_micros: 100000,
    used_micros: 0,
    remaining_micros: 100000,
    resets_at: 1790812800,
  };
  hosted.configured = ['hosted'];
  hosted.provider = 'hosted';
  hosted.enable.mockRejectedValueOnce(new Error('Could not turn on AI.'));
  const view = render(
    <ThemeProvider theme={{ colors: {} } as DefaultTheme}>
      <AISetupPanel requestId={1} />
    </ThemeProvider>,
  );
  const start = view.getByRole('button', {
    name: 'Start chatting',
  }) as HTMLButtonElement;
  expect(hosted.enable).not.toHaveBeenCalled();
  fireEvent.click(start);
  await waitFor(() =>
    expect(view.getByRole('alert').textContent).toContain('Could not turn on'),
  );
  expect(view.getByRole('dialog')).not.toBeNull();

  // Not while the shown choice has no key: that would start another provider.
  fireEvent.click(view.getByText('Pick OpenRouter'));
  expect(start.disabled).toBe(true);
  hosted.provider = 'openrouter';
  hosted.configured = ['hosted', 'openrouter'];
  view.rerender(
    <ThemeProvider theme={{ colors: {} } as DefaultTheme}>
      <AISetupPanel requestId={1} />
    </ThemeProvider>,
  );
  expect(start.disabled).toBe(false);
  fireEvent.click(start);
  await waitFor(() => expect(view.queryByRole('dialog')).toBeNull());
  expect(hosted.enable).toHaveBeenCalledTimes(1);
});

it('opens for a configured provider only when OpenRouter sent someone back', () => {
  hosted.configured = ['openrouter'];
  const panel = (
    <ThemeProvider theme={{ colors: {} } as DefaultTheme}>
      <AISetupPanel />
    </ThemeProvider>
  );
  const view = render(panel);
  expect(view.queryByRole('dialog')).toBeNull();
  view.unmount();

  sessionStorage.setItem('atomic.ai.openSetup', 'true');
  const returned = render(panel);
  fireEvent.click(returned.getByRole('button', { name: 'Start chatting' }));
  expect(returned.queryByRole('dialog')).toBeNull();
  expect(sessionStorage.getItem('atomic.ai.openSetup')).toBeNull();
});

it('never opens onboarding for a SaaS instance, even before status has loaded', () => {
  hosted.managed = true;
  const panel = (requestId: number) => (
    <ThemeProvider theme={{ colors: {} } as DefaultTheme}>
      <AISetupPanel requestId={requestId} />
    </ThemeProvider>
  );
  const view = render(panel(0));
  expect(view.queryByRole('dialog')).toBeNull();
  expect(hosted.enable).not.toHaveBeenCalled();
  view.rerender(panel(1));
  expect(view.getByRole('dialog')).not.toBeNull();
});
