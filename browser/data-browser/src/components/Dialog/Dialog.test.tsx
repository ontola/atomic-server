// @vitest-environment jsdom
import { afterEach, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { ThemeProvider } from 'styled-components';
import { Dialog } from '@tomic/ui/components/Dialog/index';
import { buildTheme } from '@tomic/ui/buildTheme';
import { DialogGlobalContextProvider } from './DialogGlobalContextProvider';

// jsdom has no modal dialogs.
HTMLDialogElement.prototype.showModal ??= function showModal() {
  this.setAttribute('open', '');
};

afterEach(cleanup);

const cancelEvent = (bubbles: boolean) =>
  new Event('cancel', { bubbles, cancelable: true });

function renderDialog() {
  const onClose = vi.fn();
  const dialog = (show: boolean) => (
    <ThemeProvider theme={buildTheme(false, '#1b50d8')}>
      <DialogGlobalContextProvider>
        <Dialog show={show} onClose={onClose} onClosed={() => undefined}>
          <input type='file' aria-label='Upload' />
        </Dialog>
      </DialogGlobalContextProvider>
    </ThemeProvider>
  );
  // The portal exists from the second render on.
  const { rerender } = render(dialog(false));
  rerender(dialog(true));

  return onClose;
}

it('stays open when the file chooser of an input in it is cancelled', () => {
  const onClose = renderDialog();
  const event = cancelEvent(true);

  fireEvent(screen.getByLabelText('Upload'), event);

  expect(onClose).not.toHaveBeenCalled();
  expect(event.defaultPrevented).toBe(false);
});

it('closes when the dialog itself is cancelled', () => {
  const onClose = renderDialog();
  const event = cancelEvent(false);

  fireEvent(screen.getByRole('dialog'), event);

  expect(onClose).toHaveBeenCalledExactlyOnceWith(false);
  expect(event.defaultPrevented).toBe(true);
});
