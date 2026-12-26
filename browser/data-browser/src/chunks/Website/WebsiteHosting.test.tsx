// @vitest-environment jsdom
// @wc-ignore-file
import { useState } from 'react';
import { act, cleanup, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ThemeProvider } from 'styled-components';
import { StoreContext, type Resource, type Store } from '@tomic/react';
import { buildTheme } from '../../styling';

vi.mock('@components/ResourceContextMenu', () => ({
  useCustomContextItems: () => undefined,
}));
vi.mock('@tomic/lib', async importOriginal => ({
  ...(await importOriginal<typeof import('@tomic/lib')>()),
  signRequest: async () => ({}),
}));
vi.mock('./websiteModel', async importOriginal => ({
  ...(await importOriginal<typeof import('./websiteModel')>()),
  readWebsite: async () => ({ terms: {} }),
  websiteTermValue: () => undefined,
}));

import { WebsiteHosting } from './WebsiteHosting';
import { readWebsiteRelease } from './websiteExport';
import type { HostingUnavailableError } from './hostingClient';

const DISABLED = JSON.stringify({
  'https://atomicdata.dev/properties/description':
    'Website hosting is disabled. Configure ATOMIC_WEBSITE_ORIGIN on your server.',
});
const fetch = vi.fn();
const notifyError = vi.fn();
let unhosted = false;
const store = {
  getServerUrl: () => 'https://atomic.example',
  getDrive: () => 'did:ad:drive',
  getAgent: () => ({ subject: 'owner' }),
  isUnhostedDrive: () => unhosted,
  notifyError,
} as unknown as Store;

const Page = () => {
  const [off, setOff] = useState<HostingUnavailableError['reason']>();

  return (
    <WebsiteHosting
      project='did:ad:website'
      canWrite
      saveRelease={vi.fn()}
      hostingOff={off}
      setHostingOff={setOff}
    />
  );
};

const open = () =>
  act(async () => {
    render(
      <ThemeProvider theme={buildTheme(false, '#1b50d8')}>
        <StoreContext.Provider value={store}>
          <Page />
        </StoreContext.Provider>
      </ThemeProvider>,
    );
  });
const readRelease = () =>
  readWebsiteRelease(store, 'did:ad:drive', {
    subject: 'did:ad:website',
  } as Resource);
const answer = (status: number, body: string) =>
  fetch.mockImplementation(async () => new Response(body, { status }));

beforeEach(() => {
  unhosted = false;
  vi.stubGlobal('fetch', fetch);
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

describe('a place that cannot publish websites', () => {
  it('says so without asking anyone when no server hosts the drive', async () => {
    unhosted = true;
    await open();

    expect(screen.getByRole('status').textContent).toContain(
      'No server hosts this drive',
    );
    await expect(readRelease()).resolves.toBeUndefined();
    expect(fetch).not.toHaveBeenCalled();
    expect(notifyError).not.toHaveBeenCalled();
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('says so when the server has website hosting turned off', async () => {
    answer(400, DISABLED);
    await open();

    expect(screen.getByRole('status').textContent).toContain(
      'not turned on for this server',
    );
    await expect(readRelease()).resolves.toBeUndefined();
    expect(notifyError).not.toHaveBeenCalled();
    expect(screen.queryByRole('alert')).toBeNull();
    expect(screen.getByRole('button')).toHaveProperty('disabled', true);
  });

  it('notices on focus that hosting was turned on', async () => {
    answer(400, DISABLED);
    await open();
    answer(200, JSON.stringify({ url: 'https://site.example', state: null }));
    await act(async () => void window.dispatchEvent(new Event('focus')));

    expect(screen.getByRole('status').textContent).toBe('Checking changes…');
  });
});

it('still reports a server that fails', async () => {
  answer(503, 'Hosting temporarily unavailable');
  await open();

  expect(screen.getByRole('alert').textContent).toBe(
    'Could not load website hosting status: Hosting temporarily unavailable',
  );
  expect(notifyError).toHaveBeenCalledTimes(1);
  await expect(readRelease()).rejects.toThrow('temporarily unavailable');
});
