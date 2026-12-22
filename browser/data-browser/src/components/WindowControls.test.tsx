// @vitest-environment jsdom
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
} from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

const appWindow = vi.hoisted(() => ({
  label: 'main',
  isMaximized: vi.fn(),
  onResized: vi.fn(),
  minimize: vi.fn(),
  toggleMaximize: vi.fn(),
  close: vi.fn(),
}));

vi.mock('@tauri-apps/api/window', () => ({
  getCurrentWindow: () => appWindow,
}));
vi.mock('@components/LocaleContext', () => ({ LocaleProvider: vi.fn() }));

import { WindowControls } from './WindowControls';

beforeEach(() => {
  HTMLElement.prototype.showPopover = vi.fn();
  appWindow.isMaximized.mockResolvedValue(false);
  appWindow.onResized.mockResolvedValue(() => undefined);
});

afterEach(() => {
  cleanup();
  document.body.innerHTML = '';
  vi.clearAllMocks();
});

const button = (name: string) => screen.getByLabelText(name);

it('runs the window commands', async () => {
  await act(async () => void render(<WindowControls />));
  fireEvent.click(button('Minimize'));
  fireEvent.click(button('Maximize'));
  fireEvent.click(button('Close'));

  expect(appWindow.minimize).toHaveBeenCalledOnce();
  expect(appWindow.toggleMaximize).toHaveBeenCalledOnce();
  expect(appWindow.close).toHaveBeenCalledOnce();
});

it('follows the real maximized state', async () => {
  await act(async () => void render(<WindowControls />));
  expect(button('Maximize')).toBeTruthy();

  appWindow.isMaximized.mockResolvedValue(true);
  await act(async () => appWindow.onResized.mock.calls[0][0]());
  expect(button('Restore')).toBeTruthy();
});

it('moves into the top modal and back out when it goes', async () => {
  const modal = () => {
    const dialog = document.createElement('dialog');
    // jsdom has no showModal, nor the `:modal` that goes with it.
    vi.spyOn(dialog, 'matches').mockReturnValue(true);

    return dialog;
  };

  const first = modal();
  const second = modal();

  await act(async () => void render(<WindowControls />));
  await act(async () => document.body.append(first));
  expect(first.contains(button('Close'))).toBe(true);

  // Opened later, so on top, although it comes first in the document.
  await act(async () => document.body.prepend(second));
  expect(second.contains(button('Close'))).toBe(true);

  await act(async () => second.remove());
  expect(first.contains(button('Close'))).toBe(true);

  await act(async () => first.remove());
  expect(button('Close').closest('dialog')).toBeNull();
});
