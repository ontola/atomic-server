// @wc-ignore-file
// @vitest-environment jsdom
import { afterEach, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import {
  ThemeProvider,
  buildTheme,
} from '../../../../resource-ui/test/providers.js';

const ai = vi.hoisted(() => ({ enableAI: true, askAI: vi.fn() }));

vi.mock('@tomic/react', async original => ({
  ...(await original<typeof import('@tomic/react')>()),
  useStore: () => ({}),
}));
vi.mock('../../components/AI/AISettingsContext', () => ({
  useAISettings: () => ai,
}));
vi.mock('../../components/AI/AISidebarContext', () => ({
  useAISidebar: () => ai,
}));
vi.mock('../../chunks/Templates/catalog', () => ({
  starterTemplates: () => [],
}));
vi.mock('./DriveHome', () => ({
  QuickCreateCards: () => null,
  SectionTitle: 'h2',
}));

import { EmptyDriveStart } from './EmptyDriveStart';

const DRIVE = 'did:ad:drive';

afterEach(cleanup);

function start(enableAI: boolean) {
  ai.enableAI = enableAI;
  render(
    <ThemeProvider theme={buildTheme()}>
      <EmptyDriveStart drive={DRIVE} onActive={() => undefined} />
    </ThemeProvider>,
  );
}

it('opens the assistant with a prompt about this drive', () => {
  start(true);
  fireEvent.click(screen.getByRole('button', { name: 'Ask AI' }));

  expect(ai.askAI).toHaveBeenCalledOnce();
  expect(JSON.stringify(ai.askAI.mock.calls[0])).toContain(DRIVE);
});

it('offers no assistant where AI is off', () => {
  start(false);

  expect(screen.queryByRole('button', { name: 'Ask AI' })).toBeNull();
});
