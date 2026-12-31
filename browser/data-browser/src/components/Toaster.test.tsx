// @vitest-environment jsdom
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
} from '@testing-library/react';
import { createPortal } from 'react-dom';
import toast from 'react-hot-toast';
import { ThemeProvider, type DefaultTheme } from 'styled-components';
import { defaultUITheme } from '@tomic/ui/theme';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

vi.mock('../helpers/AppSettings', () => ({
  useSettings: () => ({ navbarTop: true }),
}));
vi.mock('../helpers/sentry', () => ({ isErrorReportingEnabled: () => false }));

import { Toaster } from './Toaster';

const showPopover = vi.fn();

beforeEach(() => {
  HTMLElement.prototype.showPopover = showPopover;
  window.matchMedia = vi.fn().mockReturnValue({ matches: true });
});

afterEach(() => {
  toast.remove();
  cleanup();
  document.body.innerHTML = '';
  vi.restoreAllMocks();
  showPopover.mockClear();
});

it('shows a message above an open dialog, and keeps it when that closes', async () => {
  // jsdom has no showModal, nor the `:modal` that goes with it.
  vi.spyOn(HTMLDialogElement.prototype, 'matches').mockReturnValue(true);
  const pressedOutside = vi.fn();
  // Dialogs have a portal of their own, as in the app.
  const dialogs = document.body.appendChild(document.createElement('div'));

  const app = (open: boolean) => (
    <ThemeProvider theme={defaultUITheme as unknown as DefaultTheme}>
      <Toaster />
      {/* eslint-disable-next-line jsx-a11y/no-noninteractive-element-interactions -- as the real dialog does */}
      {open && createPortal(<dialog onMouseDown={pressedOutside} />, dialogs)}
    </ThemeProvider>
  );
  const { container, rerender } = render(app(false));
  await act(async () => rerender(app(true)));
  await act(async () => void toast.error('Nothing was changed'));

  const message = () => screen.getByText('Nothing was changed');
  expect(message().closest('dialog')).not.toBeNull();
  expect(message().closest('[popover]')).toBe(showPopover.mock.contexts[0]);

  fireEvent.mouseDown(message());
  expect(pressedOutside).not.toHaveBeenCalled();

  await act(async () => rerender(app(false)));
  expect(container.contains(message())).toBe(true);
});
