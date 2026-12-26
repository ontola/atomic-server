// @vitest-environment jsdom
// @wc-ignore-file
import { act, cleanup, renderHook, waitFor } from '@testing-library/react';
import { createRequire } from 'node:module';
import type { ReactNode } from 'react';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import {
  Agent,
  Datatype,
  JSCryptoProvider,
  LoroLoader,
  preferencesSchema,
  type JSONValue,
  type Resource,
} from '@tomic/lib';
import { Store, StoreContext, useCurrentAgent } from '@tomic/react';
import { Panel, usePanelList } from './usePanelList';

vi.mock('../../helpers/AppSettings', () => ({
  useSettings: () => ({ agent: useCurrentAgent()[0] }),
}));

const PROP = preferencesSchema.properties.sidebarPanels;
const asJson = (value: JSONValue) =>
  typeof value === 'object' ? Datatype.JSON : undefined;
const keyOf = (agent?: Agent) =>
  `atomic.sidebar-panels:${agent?.subject ?? 'anonymous'}`;
const cached = (agent?: Agent) =>
  JSON.parse(localStorage.getItem(keyOf(agent)) ?? 'null');

// jsdom looks like a browser to the Loro loader, which then fetches the wasm
// over HTTP. The node build is the same engine.
beforeAll(() => {
  (LoroLoader as unknown as { _Loro: unknown })._Loro = createRequire(
    import.meta.url,
  )('loro-crdt');
});

afterEach(() => {
  cleanup();
  localStorage.clear();
});

const newAgent = async () => {
  const keys = await Agent.generateKeyPair();

  return new Agent(
    new JSCryptoProvider(keys.privateKey),
    `did:ad:agent:${keys.publicKey}`,
  );
};

/** A device with the account's private drive on it, which has no server. */
async function device(value?: JSONValue) {
  const agent = await newAgent();
  const store = new Store({ agent, inMemory: true });
  const errors = vi.fn();
  store.notifyError = errors;

  const addHome = async (panels?: JSONValue) => {
    const home = await store.ensurePrivateDrive('Home', { unhosted: true });

    if (panels !== undefined) {
      await home.set(PROP, panels, false, asJson(panels));
      await home.save();
    }

    return home;
  };

  const home = await addHome(value);

  const wrapper = ({ children }: { children: ReactNode }) => (
    <StoreContext value={store}>{children}</StoreContext>
  );

  return {
    agent,
    store,
    home,
    errors,
    addHome,
    render: () => renderHook(() => usePanelList(), { wrapper }),
  };
}

type Hook = Awaited<ReturnType<Awaited<ReturnType<typeof device>>['render']>>;
const shown = (hook: Hook, panel: Panel) =>
  hook.result.current.enabledPanels.has(panel);
const settled = () => act(() => new Promise(r => setTimeout(r, 50)));
const stored = (home: Resource) => home.get(PROP);

describe('usePanelList', () => {
  it('shows everything but ontologies by default, and writes nothing', async () => {
    const { render, home, agent } = await device();
    const hook = render();
    await settled();

    expect([...hook.result.current.enabledPanels]).toEqual(
      Object.values(Panel).filter(p => p !== Panel.Ontologies),
    );
    expect(stored(home)).toBeUndefined();
    expect(cached(agent)).toBeNull();
  });

  it('saves a choice on the private drive and shows it everywhere at once', async () => {
    const { render, home, agent } = await device({ messages: false });
    const one = render();
    const other = render();
    await settled();

    act(() => one.result.current.disablePanel(Panel.Apps));
    // Before the write has landed, over the older value of the drive.
    expect(shown(one, Panel.Apps)).toBe(false);
    expect(shown(other, Panel.Apps)).toBe(false);
    expect(shown(other, Panel.Messages)).toBe(false);

    await settled();
    expect(stored(home)).toEqual({ messages: false, apps: false });
    expect(cached(agent)).toEqual({ messages: false, apps: false });

    act(() => other.result.current.enablePanel(Panel.Messages));
    await settled();
    expect(stored(home)).toEqual({ messages: true, apps: false });
  });

  it('keeps both of two quick toggles', async () => {
    const { render, home } = await device({ messages: false });
    const hook = render();
    await settled();

    act(() => {
      hook.result.current.disablePanel(Panel.Apps);
      hook.result.current.disablePanel(Panel.Tasks);
    });
    act(() => hook.result.current.enablePanel(Panel.Messages));
    await settled();

    const expected = { messages: true, apps: false, tasks: false };
    expect(stored(home)).toEqual(expected);
    expect(shown(hook, Panel.Tasks)).toBe(false);
  });

  it('keeps names it does not know', async () => {
    const { render, home } = await device({ drives: false, activity: true });
    const hook = render();
    await settled();
    act(() => hook.result.current.disablePanel(Panel.Favorites));
    await settled();

    expect(stored(home)).toEqual({
      drives: false,
      activity: true,
      favorites: false,
    });
  });

  it.each([['text'], [['apps']], [3], [{ apps: 'no' }]])(
    'treats the malformed value %j as no choice',
    async value => {
      const { render, home } = await device(value);
      const hook = render();
      await settled();
      expect(shown(hook, Panel.Apps)).toBe(true);
      expect(shown(hook, Panel.Ontologies)).toBe(false);

      act(() => hook.result.current.disablePanel(Panel.Apps));
      await settled();
      expect(stored(home)).toEqual({ apps: false });
    },
  );

  it('follows a change from another device and caches it for the next start', async () => {
    const { render, home, agent } = await device({ messages: false });
    const hook = render();
    await settled();
    expect(cached(agent)).toEqual({ messages: false });

    await act(() => home.set(PROP, { apps: false }, false, Datatype.JSON));
    await settled();
    expect(shown(hook, Panel.Messages)).toBe(true);
    expect(shown(hook, Panel.Apps)).toBe(false);
    expect(cached(agent)).toEqual({ apps: false });

    // The next start, before the drive is there.
    const start = new Store({ agent, inMemory: true });
    const first = renderHook(() => usePanelList(), {
      wrapper: ({ children }: { children: ReactNode }) => (
        <StoreContext value={start}>{children}</StoreContext>
      ),
    });
    expect(shown(first, Panel.Apps)).toBe(false);
  });

  it('works signed out, on this device only', () => {
    const store = new Store({ inMemory: true });
    const hook = renderHook(() => usePanelList(), {
      wrapper: ({ children }: { children: ReactNode }) => (
        <StoreContext value={store}>{children}</StoreContext>
      ),
    });

    act(() => hook.result.current.enablePanel(Panel.Ontologies));
    act(() => hook.result.current.disablePanel(Panel.Apps));
    expect(shown(hook, Panel.Ontologies)).toBe(true);
    expect(shown(hook, Panel.Apps)).toBe(false);
    expect(cached()).toEqual({ ontologies: true, apps: false });
  });

  it('reports a failed write once, and keeps showing the choice', async () => {
    const { render, home, errors } = await device({ messages: false });
    const hooks = [render(), render(), render()];
    await settled();
    vi.spyOn(home, 'save').mockRejectedValue(new Error('refused'));

    act(() => hooks[0].result.current.disablePanel(Panel.Apps));
    await settled();
    expect(errors).toHaveBeenCalledOnce();
    expect(shown(hooks[1], Panel.Apps)).toBe(false);
  });
});

describe('the lists this device used to keep', () => {
  const seed = (optedIn?: Panel[], hidden?: Panel[]) => {
    if (optedIn)
      localStorage.setItem('atomic.sidebar-panels', JSON.stringify(optedIn));
    if (hidden)
      localStorage.setItem(
        'atomic.sidebar-hidden-panels',
        JSON.stringify(hidden),
      );
  };

  it('moves what differs from the default onto the drive, in one write', async () => {
    seed([Panel.Ontologies], [Panel.Messages]);
    const { render, home } = await device();
    const save = vi.spyOn(home, 'save');
    const hooks = [render(), render(), render()];
    expect(shown(hooks[0], Panel.AIChats)).toBe(false);
    await settled();

    expect(stored(home)).toEqual({
      ontologies: true,
      aichats: false,
      messages: false,
    });
    expect(save).toHaveBeenCalledOnce();
  });

  it('go to the first account only', async () => {
    seed([Panel.AIChats], [Panel.Messages]);
    const { render, store, home, addHome } = await device();
    const hook = render();
    await settled();
    expect(stored(home)).toEqual({ messages: false });

    store.setAgent(await newAgent());
    const secondHome = await addHome();
    await settled();
    expect(shown(hook, Panel.Messages)).toBe(true);
    expect(stored(secondHome)).toBeUndefined();
  });

  it('writes nothing when nothing differs', async () => {
    seed([Panel.AIChats], []);
    const { render, home, agent } = await device();
    render();
    await settled();

    expect(stored(home)).toBeUndefined();
    expect(cached(agent)).toBeNull();
  });

  it('never overrides the drive', async () => {
    seed([], [Panel.Messages]);
    const { render, home } = await device({ apps: false });
    const hook = render();
    await settled();

    expect(stored(home)).toEqual({ apps: false });
    expect(shown(hook, Panel.Messages)).toBe(true);
    expect(shown(hook, Panel.AIChats)).toBe(true);
  });
});

it('keeps two accounts on one device apart', async () => {
  const { render, store, home, agent, addHome } = await device({
    messages: false,
  });
  const second = await newAgent();
  store.setAgent(second);
  const secondHome = await addHome();
  store.setAgent(agent);

  const hook = render();
  await settled();
  act(() => hook.result.current.disablePanel(Panel.Apps));
  await settled();

  act(() => store.setAgent(second));
  expect(shown(hook, Panel.Apps)).toBe(true);
  await settled();
  expect(cached(second)).toBeNull();
  expect(stored(secondHome)).toBeUndefined();

  act(() => hook.result.current.disablePanel(Panel.Tasks));
  await waitFor(() => expect(stored(secondHome)).toEqual({ tasks: false }));

  expect(stored(home)).toEqual({ messages: false, apps: false });
  expect(cached(agent)).toEqual({ messages: false, apps: false });

  act(() => store.setAgent(agent));
  await settled();
  expect(shown(hook, Panel.Apps)).toBe(false);
  expect(shown(hook, Panel.Tasks)).toBe(true);
  expect(stored(secondHome)).toEqual({ tasks: false });
});
