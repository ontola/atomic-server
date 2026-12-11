// @vitest-environment jsdom
// @wc-ignore-file
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from '@testing-library/react';
import { Store } from '@tomic/lib';
import { StoreContext } from '@tomic/react';
import { ThemeProvider } from 'styled-components';
import { afterEach, expect, it, vi } from 'vitest';
import { DialogGlobalContextProvider } from './Dialog/DialogGlobalContextProvider';
import { PairingLinkHandler } from './PairingLinkHandler';
import { PairingFlowProvider } from './pairing/PairingFlowProvider';
import { deliverDeepLink } from '../helpers/deepLinkQueue';
import { buildTheme } from '../styling';

const runPairing = vi.hoisted(() => vi.fn());

vi.mock('../helpers/pairing', () => ({ runPairing }));

vi.mock('../hooks/useNavigateWithTransition', () => ({
  useNavigateWithTransition: () => vi.fn(),
}));

const theme = buildTheme(false, '#1b50d8');
const WAIT = { timeout: 10_000 };
let n = 0;

/** A fresh node each time: the queue handles a given link once per page. */
function nodeCode(): string {
  n++;

  return `atomic:node:${n.toString(16).padStart(2, '0').repeat(32)}`;
}

function show() {
  render(
    <ThemeProvider theme={theme}>
      <StoreContext.Provider value={new Store()}>
        <DialogGlobalContextProvider>
          <PairingFlowProvider>
            <PairingLinkHandler />
          </PairingFlowProvider>
        </DialogGlobalContextProvider>
      </StoreContext.Provider>
    </ThemeProvider>,
  );
}

/** What the shell does with a link the OS handed it. */
function linkFromShell(uri: string) {
  window.dispatchEvent(new CustomEvent('atomic-deep-link', { detail: uri }));
}

// jsdom has no modal <dialog>; opening one is all these tests need from it.
HTMLDialogElement.prototype.showModal = function showModal() {
  this.setAttribute('open', '');
};

HTMLDialogElement.prototype.close = function close() {
  this.removeAttribute('open');
  this.dispatchEvent(new Event('close'));
};

afterEach(() => {
  cleanup();
  runPairing.mockReset();
});

it('asks before pairing with the node of a link, naming it', async () => {
  runPairing.mockResolvedValue({ ok: true, outcome: undefined });
  show();
  const code = nodeCode();
  linkFromShell(code);

  const pair = await screen.findByRole('button', { name: 'Pair' }, WAIT);
  const shortId = code.slice('atomic:node:'.length).slice(0, 12);
  expect(screen.getByText(`Pair with ${shortId}…?`)).toBeTruthy();
  expect(runPairing).not.toHaveBeenCalled();

  fireEvent.click(pair);

  await waitFor(() => expect(runPairing).toHaveBeenCalledTimes(1), WAIT);
  expect(runPairing.mock.calls[0][0]).toBe(code);
});

it('does not pair when the question is cancelled', async () => {
  show();
  linkFromShell(nodeCode());

  await screen.findByRole('button', { name: 'Pair' }, WAIT);
  fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));

  await waitFor(
    () => expect(screen.queryByRole('button', { name: 'Pair' })).toBeNull(),
    WAIT,
  );
  expect(runPairing).not.toHaveBeenCalled();
});

it('pairs directly with a code entered in the app', async () => {
  runPairing.mockResolvedValue({ ok: true, outcome: undefined });
  show();
  const code = nodeCode();
  deliverDeepLink(code);

  await waitFor(() => expect(runPairing).toHaveBeenCalledTimes(1), WAIT);
  expect(runPairing.mock.calls[0][0]).toBe(code);
});
