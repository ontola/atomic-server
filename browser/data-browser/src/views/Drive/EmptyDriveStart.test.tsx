// @wc-ignore-file
// @vitest-environment jsdom
import { afterEach, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import {
  ThemeProvider,
  buildTheme,
} from '../../../../resource-ui/test/providers.js';

const ai = vi.hoisted(() => ({ enableAI: true, askAI: vi.fn() }));
const notifyError = vi.hoisted(() => vi.fn());

vi.mock('@tomic/react', async original => ({
  ...(await original<typeof import('@tomic/react')>()),
  useStore: () => ({ notifyError }),
}));
vi.mock('../../components/AI/AISettingsContext', () => ({
  useAISettings: () => ai,
}));
vi.mock('../../components/AI/AISidebarContext', () => ({
  useAISidebar: () => ai,
}));
vi.mock('../../chunks/Templates/catalog', () => ({
  starterTemplates: () => [
    { id: 'team', title: 'Team', description: '', icon: '', parts: [] },
  ],
}));
vi.mock('../../chunks/Templates/instantiate', () => ({
  instantiateTemplate: async () => {
    throw new Error('Halfway');
  },
}));
vi.mock('./DriveHome', () => ({
  QuickCreateCards: () => null,
  SectionTitle: 'h2',
}));

import EmptyDriveStart from './EmptyDriveStart';

const DRIVE = 'did:ad:drive';

afterEach(cleanup);

function start(enableAI: boolean) {
  const onActive = vi.fn();
  ai.enableAI = enableAI;
  render(
    <ThemeProvider theme={buildTheme()}>
      <EmptyDriveStart drive={DRIVE} onActive={onActive} />
    </ThemeProvider>,
  );

  return onActive;
}

it('opens the assistant with a prompt about this drive', () => {
  start(true);
  fireEvent.click(screen.getByRole('button', { name: 'Ask AI' }));

  expect(ai.askAI).toHaveBeenCalledOnce();
  expect(JSON.stringify(ai.askAI.mock.calls[0])).toContain(DRIVE);
});

it('gives the drive page back after a starter failed', async () => {
  const onActive = start(false);
  fireEvent.click(screen.getByRole('button', { name: 'Use this starter' }));

  await vi.waitFor(() =>
    expect(onActive.mock.calls).toEqual([[true], [false]]),
  );
  expect(notifyError).toHaveBeenCalledWith(new Error('Halfway'));
});

it('offers no assistant where AI is off', () => {
  start(false);

  expect(screen.queryByRole('button', { name: 'Ask AI' })).toBeNull();
});
