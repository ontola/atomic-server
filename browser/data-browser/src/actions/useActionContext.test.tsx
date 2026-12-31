// @vitest-environment jsdom
// @wc-ignore-file
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { cleanup, renderHook } from '@testing-library/react';
import { core, dataBrowser, Resource, Store } from '@tomic/react';
import { resourceActions } from './resourceActions';
import { useActionContext } from './useActionContext';

const here = 'atomic:here';
const there = 'atomic:there';
const task = 'atomic:task';
let store: Store;

vi.mock('loro-crdt/web', () => import('loro-crdt/nodejs'));
vi.mock('@tomic/react', async importOriginal => ({
  ...(await importOriginal<typeof import('@tomic/react')>()),
  useStore: () => store,
  useDrive: () => [here],
  useCanWrite: () => true,
  useResource: (subject: string) => store.resources.get(subject),
  useString: (resource: Resource, property: string) => [resource.get(property)],
}));
vi.mock('../helpers/useCurrentSubject', () => ({
  useCurrentSubject: () => [undefined],
}));
vi.mock('../hooks/useNavigateWithTransition', () => ({
  useNavigateWithTransition: () => vi.fn(),
}));
vi.mock('../hooks/useQueryScope', () => ({
  useQueryScopeHandler: () => ({}),
}));
vi.mock('../helpers/useNewRoute', () => ({ useNewRoute: () => vi.fn() }));
vi.mock('../hooks/usePrivateDrive', () => ({ usePrivateDrive: () => ({}) }));
vi.mock('../hooks/useFavorites', () => ({ useFavorites: () => [[]] }));
vi.mock('@tomic/resource-ui/hooks/useInlineTitleAffordances', () => ({
  useInlineTitleAffordances: () => false,
}));
vi.mock('../components/AI/AISidebarContext', () => ({
  useAISidebar: () => ({}),
}));
vi.mock('../components/RightPanel/RightPanelContext', () => ({
  useRightPanel: () => ({}),
}));

function put(subject: string, values: [string, string][]) {
  const resource = new Resource(subject);
  resource.applyHydratedValues(values);
  resource.loading = false;
  store.resources.set(subject, resource);
}

beforeEach(() => {
  store = new Store({ serverUrl: 'https://example.com', connect: false });
  put(here, [[dataBrowser.properties.trashFolder, 'atomic:trash-here']]);
  put(there, [[dataBrowser.properties.trashFolder, 'atomic:trash-there']]);
});
afterEach(cleanup);

const offered = (
  id: string,
  overrides?: Parameters<typeof useActionContext>[1],
) => {
  const { result } = renderHook(() => useActionContext(task, overrides));
  const action = resourceActions.find(a => a.id === id)!;

  return { ctx: result.current, offered: !!action.available?.(result.current) };
};

it('trashes and restores in the drive of the resource, not the open one', () => {
  const trash = vi.spyOn(store, 'trash').mockResolvedValue(undefined as never);
  put(task, [[core.properties.parent, there]]);
  const { ctx } = offered('trash', { drive: there });
  expect(ctx).toMatchObject({
    drive: there,
    trashFolder: 'atomic:trash-there',
  });
  void resourceActions.find(a => a.id === 'trash')!.run(ctx);
  expect(trash).toHaveBeenCalledWith(task, there);

  put(task, [[core.properties.parent, 'atomic:trash-there']]);
  expect(offered('restore').offered).toBe(false);
  expect(offered('restore', { drive: there }).offered).toBe(true);
});

it('leaves out changes to a read-only resource', () => {
  put(task, [[core.properties.parent, here]]);
  expect(offered('trash').offered).toBe(true);
  expect(offered('trash', { readOnly: true }).offered).toBe(false);
});
