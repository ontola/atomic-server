// @vitest-environment jsdom
// @wc-ignore-file
import { act, cleanup, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ThemeProvider } from 'styled-components';
import { StoreContext, type Resource, type Store } from '@tomic/react';
import { DialogGlobalContextProvider } from '@components/Dialog/DialogGlobalContextProvider';
import { buildTheme } from '../../styling';
import type { WebsiteDraft } from './websiteExport';
import type { ShownItem } from './websiteContent';

const app = vi.hoisted(() => ({
  service: 'https://account.example' as string | null,
  menu: [] as { id: string; disabled?: boolean; onClick: () => void }[],
  navigate: vi.fn(),
  openExternal: vi.fn(),
  save: vi.fn(),
  success: vi.fn(),
  toConfirm: vi.fn(),
}));

vi.mock('@components/ResourceContextMenu', () => ({
  useCustomContextItems: (items: typeof app.menu) => {
    app.menu = items;
  },
}));
vi.mock('@tomic/lib', async importOriginal => ({
  ...(await importOriginal<typeof import('@tomic/lib')>()),
  signRequest: async () => ({}),
}));
vi.mock('@tomic/react', async importOriginal => ({
  ...(await importOriginal<typeof import('@tomic/react')>()),
  useResource: () => ({}),
  useString: () => ['Bakery'],
}));
vi.mock('react-hot-toast', () => ({ default: { success: app.success } }));
vi.mock('@helpers/managed/cloudSync', () => ({
  getAccountServiceUrl: () => app.service,
}));
vi.mock('@helpers/openExternal', () => ({ openExternal: app.openExternal }));
vi.mock('../../hooks/useNavigateWithTransition', () => ({
  useNavigateWithTransition: () => app.navigate,
}));
vi.mock('./websiteExport', () => ({ saveWebsiteRelease: app.save }));
vi.mock('./websiteShown', async importOriginal => ({
  ...(await importOriginal<typeof import('./websiteShown')>()),
  itemsToConfirm: app.toConfirm,
}));
vi.mock('@views/ResourceInline', () => ({
  ResourceInline: ({ subject }: { subject: string }) => <i>{subject}</i>,
}));

// jsdom has no modal <dialog>; opening one is all these tests need from it.
HTMLDialogElement.prototype.showModal = function showModal() {
  this.setAttribute('open', '');
};

HTMLDialogElement.prototype.close = function close() {
  this.removeAttribute('open');
  this.dispatchEvent(new Event('close'));
};

import { paths } from '../../routes/paths';
import { WebsiteHosting } from './WebsiteHosting';
import type { HostingStatus } from './hostingClient';

const DISABLED = JSON.stringify({
  'https://atomicdata.dev/properties/description':
    'Website hosting is disabled. Configure ATOMIC_WEBSITE_ORIGIN on your server.',
});
const SITE = 'https://bakery.sites.example/';
const notifyError = vi.fn();
let unhosted = false;
const store = {
  getServerUrl: () => 'https://atomic.example',
  getDrive: () => 'did:ad:drive',
  getAgent: () => ({ subject: 'owner' }),
  isUnhostedDrive: () => unhosted,
  notifyError,
} as unknown as Store;
const website = { subject: 'did:ad:website' } as Resource;

/** What the server holds: the text of each version, and which one is live. */
let versions: Record<string, string>;
/** What each version recorded that it shows. */
let recorded: Record<string, unknown>;
let state: NonNullable<HostingStatus['state']>;
/** Replaces the server's answer to a status request. */
let refusal: { status: number; body: string } | undefined;
/** What the account service says it offers. */
let service: Record<string, unknown>;

const status = (deployment?: string): HostingStatus => ({
  // A website gets its readable address when it first goes online.
  url: state.active ? SITE : 'https://3fa91c.sites.example/',
  deployment,
  state: state.deployments.length ? structuredClone(state) : null,
});

const live = (...texts: string[]) => {
  for (const text of texts) {
    versions[`v-${text}`] = text;
    state.deployments.push(`v-${text}`);
  }

  state.revision = texts.length;
  state.active = `v-${texts.at(-1)}`;
};

const fetch = vi.fn(async (input: URL | string, init?: RequestInit) => {
  const { origin, pathname } = new URL(input);

  if (origin === 'https://account.example') return Response.json(service);

  if (refusal) return new Response(refusal.body, { status: refusal.status });

  if (pathname.startsWith('/website-hosting/preview/')) {
    const id = pathname.split('/').at(-1)!;

    return Response.json({
      version: 1,
      files: { 'index.html': versions[id] },
      metadata: { shown: recorded[id] },
    });
  }

  if (pathname === '/website-hosting/activate') {
    const { deployment } = JSON.parse(String(init?.body));
    state.active = deployment;
    state.revision += 1;
    state.history.push({ deployment, actor: 'owner', at: state.revision });
  }

  return Response.json(status());
});

const draftOf = (text: string, shown: ShownItem[] = []) =>
  ({ files: { 'index.html': text }, shown }) as unknown as WebsiteDraft;

/** What the page is told when the status cannot be read. */
const onProblem = vi.fn();

const Page = (props: Partial<Parameters<typeof WebsiteHosting>[0]>) => (
  <ThemeProvider theme={buildTheme(false, '#1b50d8')}>
    <StoreContext.Provider value={store}>
      <DialogGlobalContextProvider>
        <WebsiteHosting
          resource={website}
          draft={draftOf('Bread')}
          refreshing={false}
          canWrite
          onProblem={onProblem}
          {...props}
        />
      </DialogGlobalContextProvider>
    </StoreContext.Provider>
  </ThemeProvider>
);

const open = async (props?: Parameters<typeof Page>[0]) => {
  let view!: ReturnType<typeof render>;
  await act(async () => {
    view = render(<Page {...props} />);
  });

  return view;
};

const button = (name: string) =>
  screen.queryByRole<HTMLButtonElement>('button', { name });
const click = (name: string) => act(async () => button(name)!.click());
const chooseMenuItem = (id: string) =>
  act(async () => app.menu.find(item => item.id === id)!.onClick());
const dialog = () => document.querySelector('dialog[open]')?.textContent ?? '';
const requests = (path: string) =>
  fetch.mock.calls.filter(([url]) => String(url).includes(path));

beforeEach(() => {
  unhosted = false;
  versions = {};
  recorded = {};
  app.toConfirm.mockResolvedValue([]);
  state = {
    project: website.subject,
    drive: 'did:ad:drive',
    revision: 0,
    active: null,
    deployments: [],
    history: [],
  };
  refusal = undefined;
  app.service = 'https://account.example';
  service = {};
  // Uploads like the server: a known text keeps its version, a new one adds one.
  app.save.mockImplementation(
    async (_store, _drive, _resource, artifact: WebsiteDraft) => {
      const text = artifact.files['index.html'];
      const id = `v-${text}`;

      if (!state.deployments.includes(id)) {
        versions[id] = text;
        recorded[id] = artifact.shown;
        state.deployments.push(id);
        state.revision += 1;
      }

      return status(id);
    },
  );
  vi.stubGlobal('fetch', fetch);
});
afterEach(() => {
  cleanup();
  document.body.removeAttribute('inert');
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

describe('a server that publishes websites', () => {
  it('goes online in one click and shows the link', async () => {
    await open();
    await click('Publish');

    expect(state.active).toBe('v-Bread');
    expect(dialog()).toContain('Your website is online');
    expect(dialog()).toContain('Anyone with this link can open it.');
    expect(dialog()).toContain(SITE);
    expect(button('Online')).not.toBeNull();
    expect(button('Publish')).toBeNull();
    expect(notifyError).not.toHaveBeenCalled();
  });

  it('asks before it shows something new of someone else, and then publishes just that', async () => {
    const team: ShownItem = {
      kind: 'table',
      subject: 'did:ad:team',
      title: 'Team',
    };
    app.toConfirm.mockResolvedValue([{ ...team, elsewhere: true }]);
    const view = await open({ draft: draftOf('Bread', [team]) });
    await click('Publish');

    expect(app.save).not.toHaveBeenCalled();
    expect(dialog()).toContain('Anyone with the link to your website');
    expect(dialog()).toContain('another or an unknown drive');
    expect(dialog()).toContain('did:ad:team');
    await click('Cancel');
    // It fades out first.
    await waitFor(() => expect(dialog()).toBe(''));
    expect(app.save).not.toHaveBeenCalled();
    expect(state.active).toBeNull();
    expect(button('Publish')!.disabled).toBe(false);

    await click('Publish');
    // What is built meanwhile was not in the list.
    view.rerender(<Page draft={draftOf('Salaries')} />);
    const confirm = [...document.querySelectorAll('dialog[open] button')].find(
      ({ textContent }) => textContent === 'Publish',
    ) as HTMLButtonElement;
    await act(async () => confirm.click());

    expect(state.active).toBe('v-Bread');
    expect(dialog()).toContain('Your website is online');
    expect(dialog()).toContain('What is on this website');
    expect(dialog()).toContain('did:ad:team');
  });

  it('compares with what the version that is online shows', async () => {
    live('Bread');
    const shown = [{ kind: 'table', subject: 'did:ad:menu' }];
    recorded['v-Bread'] = shown;
    const menu = { ...shown[0], title: 'Menu' } as ShownItem;
    await open({ draft: draftOf('Cake', [menu]) });
    await click('Update');

    expect(app.toConfirm.mock.calls[0].slice(2)).toEqual([[menu], shown]);
    expect(state.active).toBe('v-Cake');
  });

  it('shows only Online, with the same dialog, when nothing changed', async () => {
    live('Bread');
    await open();

    expect(button('Update')).toBeNull();
    expect(button('Publish')).toBeNull();
    await click('Online');
    expect(dialog()).toContain('Your website is online');
    expect(dialog()).toContain(SITE);
  });

  it('keeps changes private until Update, which only says it is done', async () => {
    live('Bread');
    await open({ draft: draftOf('Cake') });

    expect(state.active).toBe('v-Bread');
    expect(button('Online')).not.toBeNull();
    await click('Update');

    expect(state.active).toBe('v-Cake');
    expect(app.success).toHaveBeenCalledWith('Website updated');
    expect(dialog()).toBe('');
    expect(button('Update')).toBeNull();
    expect(button('Online')).not.toBeNull();
  });

  it('withholds a draft that may be a version behind, and keeps the link', async () => {
    live('Bread');
    const view = await open({ draft: draftOf('Cake'), refreshing: true });

    expect(button('Update')!.disabled).toBe(true);
    expect(button('Online')!.disabled).toBe(false);
    view.rerender(<Page draft={draftOf('Cake')} />);
    expect(button('Update')!.disabled).toBe(false);
  });

  it('cannot publish while something on the website is broken', async () => {
    await open({ isBroken: true });

    expect(button('Publish')!.disabled).toBe(true);
  });

  it('gives someone without write rights the link and nothing to press', async () => {
    live('Bread');
    await open({ draft: draftOf('Cake'), canWrite: false });

    expect(button('Update')!.disabled).toBe(true);
    await click('Online');
    expect(dialog()).toContain(SITE);
    expect(dialog()).not.toContain('until you click Update');
  });

  it('refuses to publish over what someone else published meanwhile', async () => {
    live('Bread');
    await open({ draft: draftOf('Cake') });
    state.revision += 1;
    await click('Update');

    expect(String(notifyError.mock.calls[0][0])).toContain(
      'Someone else changed this website',
    );
    expect(requests('/activate')).toHaveLength(0);
    expect(state.active).toBe('v-Bread');
    expect(app.success).not.toHaveBeenCalled();
  });

  it('knows a version by its date, also one the server has dropped', async () => {
    live('Bread', 'Cake');
    state.history = [
      { deployment: 'v-long-gone', actor: 'owner', at: 1 },
      { deployment: 'v-Cake', actor: 'owner', at: Date.UTC(2026, 4, 3, 12) },
    ];
    await open({ draft: draftOf('Cake') });
    await chooseMenuItem('website-versions');

    const history = screen
      .getAllByRole('listitem')
      .map(item => item.textContent);
    expect(history[0]).toContain('The version of May 3, 2026');
    expect(history[1]).toContain('An older version');
  });

  it('can be taken offline from the menu', async () => {
    live('Bread');
    await open();
    await chooseMenuItem('website-unpublish');

    expect(state.active).toBeNull();
    expect(button('Online')).toBeNull();
    expect(button('Publish')!.disabled).toBe(false);
  });
});

describe('a place that cannot publish websites', () => {
  const offline = 'A website needs a server that is always on.';

  it('offers a Cloud Server at its own price when the service hosts websites', async () => {
    unhosted = true;
    app.service = 'https://account.example/one';
    service = { website_hosting: true, cloud_server_price_from: '€12/month' };
    await open();

    // Nobody is asked anything before the person clicks.
    expect(fetch).not.toHaveBeenCalled();
    expect(button('Publish')!.disabled).toBe(false);
    await click('Publish');
    expect(dialog()).toContain('Put your website online');
    expect(dialog()).toContain(offline);
    expect(dialog()).toContain('from €12 per month');
    expect(dialog()).not.toContain('Sync settings');
    await click('Get a Cloud Server');
    expect(app.openExternal).toHaveBeenCalledWith(
      'https://account.example/cloud-server?drive=did%3Aad%3Adrive&name=Bakery',
    );
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(app.save).not.toHaveBeenCalled();
    expect(notifyError).not.toHaveBeenCalled();
  });

  it('shows no price when the service names none', async () => {
    unhosted = true;
    app.service = 'https://account.example/two';
    service = { website_hosting: true };
    await open();
    await click('Publish');

    expect(button('Get a Cloud Server')).not.toBeNull();
    expect(dialog()).not.toContain('from');
  });

  it.each([
    ['says nothing about websites', { cloud_server_price_from: '€12/month' }],
    ['says something else than true', { website_hosting: 'soon' }],
    ['is turned off', null],
  ])('points at Sync settings when the service %s', async (name, body) => {
    unhosted = true;
    app.service = body && `https://account.example/${encodeURIComponent(name)}`;
    service = body ?? {};
    await open();
    await click('Publish');

    expect(dialog()).toContain(offline);
    expect(button('Get a Cloud Server')).toBeNull();
    expect(dialog()).not.toContain('€');
    await click('Open Sync settings');
    expect(app.navigate).toHaveBeenCalledWith(paths.sync);
  });

  it('says so, without an offer, when the server has it turned off', async () => {
    refusal = { status: 400, body: DISABLED };
    service = { website_hosting: true };
    await open();
    await click('Publish');

    expect(dialog()).toContain(
      'Publishing websites is not turned on for this server.',
    );
    expect(button('Get a Cloud Server')).toBeNull();
    expect(requests('account.example')).toHaveLength(0);
    expect(notifyError).not.toHaveBeenCalled();
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('closes the dialog on focus once a website can be published', async () => {
    refusal = { status: 400, body: DISABLED };
    await open();
    await click('Publish');
    refusal = undefined;
    await act(async () => void window.dispatchEvent(new Event('focus')));

    expect(dialog()).not.toContain('not turned on');
    expect(button('Publish')!.disabled).toBe(false);
  });
});

it('still reports a server that fails', async () => {
  refusal = { status: 503, body: 'Hosting temporarily unavailable' };
  await open();

  expect(onProblem).toHaveBeenLastCalledWith(
    'Could not load website hosting status: Hosting temporarily unavailable',
  );
  expect(button('Publish')!.disabled).toBe(true);
  expect(notifyError).toHaveBeenCalledTimes(1);
});
