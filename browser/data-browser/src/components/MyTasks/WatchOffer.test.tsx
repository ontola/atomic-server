// @vitest-environment jsdom
// @wc-ignore-file
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
} from '@testing-library/react';
import { ThemeProvider } from 'styled-components';
import { afterEach, expect, it, vi } from 'vitest';
import { setActionsHost } from '../../embed/hostActions';
import { buildTheme } from '../../styling';
import { WatchOffer } from './WatchOffer';

const theme = buildTheme(false, '#1b50d8');

/** The app: a watch without the watch app, until it is hidden. */
function phone({ opens = true } = {}) {
  let hidden = false;
  const app = { lacksApp: true };
  const call = vi.fn(async (method: string) => {
    if (method === 'watchNeedsApp') return app.lacksApp && !hidden;
    if (method === 'hideWatchOffer') return (hidden = true);
    if (method === 'openStoreOnWatch' && opens) return true;
    throw new Error('timeout');
  });
  setActionsHost({ call });

  return { app, call };
}

const show = async (hidden = false) => {
  const view = render(
    <ThemeProvider theme={theme}>
      <WatchOffer hidden={hidden} />
    </ThemeProvider>,
  );
  await act(async () => {});

  return view;
};

const click = (name: string) =>
  act(async () => void fireEvent.click(screen.getByRole('button', { name })));
const line = () => screen.queryByTestId('watch-offer');

afterEach(() => {
  cleanup();
  setActionsHost(undefined);
});

it('opens the store on the watch, and leaves once the app is there', async () => {
  const { app, call } = phone();
  await show();
  expect(line()?.textContent).toContain('Tick off tasks on your watch');
  await click('Install');
  // Nothing from the page goes along.
  expect(call).toHaveBeenCalledWith('openStoreOnWatch', []);
  expect(screen.getByRole('status').textContent).toBe(
    'Look at your watch to finish installing.',
  );
  expect(screen.queryByRole('button', { name: 'Install' })).toBeNull();

  app.lacksApp = false;
  await act(async () => {
    document.dispatchEvent(new Event('visibilitychange'));
  });
  expect(line()).toBeNull();
});

it('says so when it did not open, and can try again', async () => {
  const { call } = phone({ opens: false });
  await show();
  await click('Install');
  expect(screen.getByRole('status').textContent).toContain('did not work');
  await click('Install');
  expect(
    call.mock.calls.filter(([method]) => method === 'openStoreOnWatch'),
  ).toHaveLength(2);
});

it.each([undefined, true, false])(
  'stays away once hidden (after a tap that opened: %s)',
  async opens => {
    phone({ opens });
    const view = await show();
    if (opens !== undefined) await click('Install');
    await click('Hide');
    expect(line()).toBeNull();
    view.unmount();
    await show();
    expect(line()).toBeNull();
  },
);

it('shows nothing in a browser, in an app without the call, or when hidden', async () => {
  await show();
  expect(line()).toBeNull();
  cleanup();

  setActionsHost({ call: async () => Promise.reject(new Error('unknown')) });
  await show();
  expect(line()).toBeNull();
  cleanup();

  phone();
  await show(true);
  expect(line()).toBeNull();
});
