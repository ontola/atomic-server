// @vitest-environment jsdom
import { act, renderHook } from '@testing-library/react';
import { core, dataBrowser } from '@tomic/lib';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { useDashboardFrame } from './useDashboardFrame.js';

const testHost = vi.hoisted(() => ({
  resources: new Map<string, FakeResource>(),
  getAgent: vi.fn(),
  getResource: vi.fn(),
  navigate: vi.fn(),
}));

type FakeResource = ReturnType<typeof makeResource>;

vi.mock('@tomic/react', async importOriginal => {
  const actual = await importOriginal<typeof import('@tomic/react')>();

  return {
    ...actual,
    useStore: () => testHost,
    useResource: (subject: string) => testHost.resources.get(subject),
    useResources: () => testHost.resources,
    useCanWrite: (resource: FakeResource) => resource.write,
    useArray: (resource: FakeResource, property: string) => [
      resource.get(property),
    ],
    useString: (resource: FakeResource, property: string) => [
      resource.get(property),
    ],
    useValue: (resource: FakeResource, property: string) => [
      resource.get(property),
    ],
  };
});

vi.mock('@tomic/resource-ui/ResourceUIHost', () => ({
  useResourceUIHost: () => ({
    links: { constructOpenURL: (subject: string) => `/open/${subject}` },
    navigateWithTransition: testHost.navigate,
  }),
}));

function makeResource(
  subject: string,
  classSubject: string,
  props: Record<string, unknown> = {},
) {
  return {
    subject,
    title: subject,
    write: true,
    error: undefined,
    hasClasses: (candidate: string) => candidate === classSubject,
    get: (property: string) => props[property],
    set: vi.fn(),
    save: vi.fn(),
    destroy: vi.fn(),
    canWrite: vi.fn(async function (this: { write: boolean }) {
      return [this.write];
    }),
  };
}

const dashboard = () => testHost.resources.get('dashboard')!;
const block = () => testHost.resources.get('block')!;
const active = () => true;
const rectangle = (subject: string) => ({
  subject,
  x: 8,
  y: 80,
  width: 300,
  height: 100,
});

beforeEach(() => {
  testHost.resources.clear();
  testHost.navigate.mockReset();
  testHost.getAgent.mockReturnValue({ subject: 'agent' });
  testHost.getResource.mockImplementation(async (subject: string) =>
    testHost.resources.get(subject),
  );

  testHost.resources.set(
    'dashboard',
    makeResource('dashboard', dataBrowser.classes.dashboard, {
      [dataBrowser.properties.dashboardBlocks]: ['block', 'other', 'linked'],
      [dataBrowser.properties.dashboardLayout]: [
        { subject: 'block', w: 4, h: 3 },
      ],
    }),
  );

  for (const [subject, parent] of [
    ['block', 'dashboard'],
    ['other', 'dashboard'],
    ['linked', 'elsewhere'],
  ]) {
    testHost.resources.set(
      subject,
      makeResource(subject, dataBrowser.classes.block, {
        [core.properties.parent]: parent,
        [dataBrowser.properties.blockKind]: 'text',
      }),
    );
  }
});

describe('dashboard collection frame', () => {
  it('scopes its snapshot and block actions to its own children', async () => {
    const { result } = renderHook(() => useDashboardFrame('dashboard'));
    const capability = result.current.capability!;

    expect(capability.snapshot.blocks.map(entry => entry.subject)).toEqual([
      'block',
      'other',
    ]);
    await expect(
      capability.request('configure', { subject: 'linked' }, active),
    ).rejects.toThrow('outside the active dashboard');
    await expect(
      capability.request('slots', { slots: [rectangle('elsewhere')] }, active),
    ).rejects.toThrow('Invalid dashboard slot');

    await act(async () => {
      await capability.request(
        'slots',
        { slots: [rectangle('block')] },
        active,
      );
    });
  });

  it('rejects overlapping or non-finite host overlays', async () => {
    const { result } = renderHook(() => useDashboardFrame('dashboard'));
    const { request } = result.current.capability!;

    await expect(
      request(
        'slots',
        { slots: [rectangle('block'), rectangle('other')] },
        active,
      ),
    ).rejects.toThrow('cannot overlap');
    await expect(
      request(
        'slots',
        { slots: [{ ...rectangle('block'), x: Infinity }] },
        active,
      ),
    ).rejects.toThrow('Invalid dashboard slot');
  });

  it('restricts writes at the dashboard and block and allows opening read-only dashboards', async () => {
    const { result, rerender } = renderHook(() =>
      useDashboardFrame('dashboard'),
    );
    const { request } = result.current.capability!;
    block().write = false;

    await expect(
      request('remove', { subject: 'block' }, active),
    ).rejects.toThrow('read-only');
    expect(block().destroy).not.toHaveBeenCalled();
    expect(dashboard().set).not.toHaveBeenCalled();

    dashboard().write = false;
    rerender();
    expect(result.current.capability?.snapshot.canWrite).toBe(false);
    await expect(
      request('rename', { name: 'Blocked' }, active),
    ).rejects.toThrow('read-only');
    await request('open', {}, active);
    expect(testHost.navigate).toHaveBeenCalledWith('/open/dashboard');
  });

  it('preserves a block height when changing its width', async () => {
    const { result } = renderHook(() => useDashboardFrame('dashboard'));
    const { request } = result.current.capability!;

    await request('resize', { subject: 'block', w: 8 }, active);
    expect(dashboard().set).toHaveBeenCalledWith(
      dataBrowser.properties.dashboardLayout,
      [{ subject: 'block', w: 8, h: 3 }],
    );
  });

  it('ignores requests from inactive frames', async () => {
    const { result } = renderHook(() => useDashboardFrame('dashboard'));

    await expect(
      result.current.capability!.request(
        'rename',
        { name: 'Blocked' },
        () => false,
      ),
    ).rejects.toThrow('Dashboard unavailable');
    expect(dashboard().set).not.toHaveBeenCalled();
  });
});
