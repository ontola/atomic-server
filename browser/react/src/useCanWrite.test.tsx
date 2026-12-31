import { act, renderHook, waitFor } from '@testing-library/react';
import { type Agent, core, Resource, Store } from '@tomic/lib';
import { createElement, type ReactNode } from 'react';
import { describe, expect, it, vi } from 'vitest';
import { StoreContext, useCanWrite, useWriteAccess } from './hooks.js';

const me = 'atomic:agent:A';
const other = 'atomic:agent:B';

const setup = () => {
  const store = new Store({ noServer: true, connect: false });
  store.setAgent({ subject: me } as Agent);
  const wrapper = ({ children }: { children: ReactNode }) =>
    createElement(StoreContext.Provider, { value: store }, children);

  const add = (
    subject: string,
    values: Parameters<Resource['applyHydratedValues']>[0] = [],
  ) => {
    const resource = new Resource(subject);
    resource.applyHydratedValues(values);
    resource.new = false;
    store.addResource(resource);

    return resource;
  };

  return { store, wrapper, add };
};

describe('useCanWrite', () => {
  it('does not turn a model denial into a grant just because both names have Atomic prefixes', async () => {
    const { add, wrapper } = setup();
    const resource = add('atomic:abc');
    const { result } = renderHook(() => useCanWrite(resource), { wrapper });
    await act(async () => {
      expect((await resource.canWrite(me))[0]).toBe(false);
    });
    expect(result.current).toBe(false);
  });

  it('follows changes to an inherited grant while offline and forgets the previous agent', async () => {
    const { store, add, wrapper } = setup();
    const parent = add('atomic:folder', [[core.properties.write, [me]]]);
    const child = add('atomic:child', [
      [core.properties.parent, parent.subject],
    ]);
    const { result } = renderHook(() => useCanWrite(child), { wrapper });
    await waitFor(() => expect(result.current).toBe(true));
    act(() => {
      parent.applyHydratedValues([[core.properties.write, [other]]]);
      store.notifyResourceUpdated(parent);
    });
    await waitFor(() => expect(result.current).toBe(false));
    act(() => store.setAgent({ subject: other } as Agent));
    await waitFor(() => expect(result.current).toBe(true));
    act(() => store.setAgent(undefined));
    expect(result.current).toBe(false);
  });

  it('keeps its answer while the same resource and agent are checked again', async () => {
    const { store, add, wrapper } = setup();
    const doc = add('atomic:doc', [[core.properties.write, [me]]]);
    const otherDoc = add('atomic:other-doc', [[core.properties.write, [me]]]);
    const answers: boolean[] = [];
    const { result, rerender } = renderHook(
      (r: Resource) => {
        const allowed = useCanWrite(r);
        answers.push(allowed);

        return allowed;
      },
      { wrapper, initialProps: doc },
    );
    await waitFor(() => expect(result.current).toBe(true));
    answers.length = 0;

    act(() => {
      doc.applyHydratedValues([[core.properties.write, [me, other]]]);
      store.notifyResourceUpdated(doc);
    });
    await act(async () => undefined);
    expect(answers.length).toBeGreaterThan(0);
    expect(answers).not.toContain(false);

    // Another resource or agent starts without an answer.
    answers.length = 0;
    rerender(otherDoc);
    expect(answers[0]).toBe(false);
    await waitFor(() => expect(result.current).toBe(true));

    answers.length = 0;
    act(() => store.setAgent({ subject: other } as Agent));
    expect(answers).not.toContain(true);
    await act(async () => undefined);
    expect(result.current).toBe(false);
  });

  it('drops its answer when the resource itself is destroyed', async () => {
    const { store, add, wrapper } = setup();
    const doc = add('atomic:doc', [[core.properties.write, [me]]]);
    const { result } = renderHook(() => useCanWrite(doc), { wrapper });
    await waitFor(() => expect(result.current).toBe(true));
    vi.spyOn(store, 'isDestroyed').mockReturnValue(true);
    act(() => store.removeResource(doc.subject));
    await waitFor(() => expect(result.current).toBe(false));
  });

  it('uses the drive grant without loading an absent intermediate parent', async () => {
    const { store, add, wrapper } = setup();
    const drive = add('atomic:drive', [[core.properties.write, [me]]]);
    store.registerUnhostedDrive(drive.subject);
    const child = add('atomic:child', [
      ['https://atomicdata.dev/properties/drive', drive.subject],
      [core.properties.parent, 'atomic:not-loaded'],
    ]);
    const reads = vi.spyOn(store, 'getResource');
    const { result } = renderHook(() => useCanWrite(child), { wrapper });
    await waitFor(() => expect(result.current).toBe(true));
    expect(reads).not.toHaveBeenCalledWith('atomic:not-loaded');
  });

  it('falls back to a cached explicit parent grant when the drive read rejects', async () => {
    const { store, add } = setup();
    const parent = add('atomic:parent', [[core.properties.write, [me]]]);
    const child = add('atomic:child', [
      ['https://atomicdata.dev/properties/drive', 'atomic:missing'],
      [core.properties.parent, parent.subject],
    ]);
    const reads = vi
      .spyOn(store, 'getResource')
      .mockRejectedValueOnce(new Error('offline'));
    expect((await child.canWrite(me))[0]).toBe(true);
    expect(reads).toHaveBeenNthCalledWith(2, parent.subject);
  });

  it('denies access during a failed drive read, recovers on hydration, and revokes on removal', async () => {
    const { store, add, wrapper } = setup();
    const child = add('atomic:child', [
      ['https://atomicdata.dev/properties/drive', 'atomic:missing'],
    ]);
    const reads = vi
      .spyOn(store, 'getResource')
      .mockRejectedValueOnce(new Error('offline'));
    const { result } = renderHook(() => useCanWrite(child), { wrapper });
    await act(async () => {
      await Promise.resolve();
    });
    expect(reads).toHaveBeenCalledWith('atomic:missing');
    expect(result.current).toBe(false);
    act(() => {
      const drive = add('atomic:missing', [[core.properties.write, [me]]]);
      store.notifyResourceUpdated(drive);
    });
    await waitFor(() => expect(result.current).toBe(true));
    act(() => store.removeResource('atomic:missing'));
    await waitFor(() => expect(result.current).toBe(false));
  });

  it('allows a new local draft but not a loop with no grants', async () => {
    const { add, wrapper } = setup();
    const draft = add('atomic:draft');
    draft.new = true;
    const cyclic = add('atomic:cycle', [
      [core.properties.parent, 'atomic:cycle'],
    ]);
    const { result, rerender } = renderHook((r: Resource) => useCanWrite(r), {
      wrapper,
      initialProps: draft,
    });
    expect(result.current).toBe(true);
    rerender(cyclic);
    await act(async () => {
      expect((await cyclic.canWrite(me))[0]).toBe(false);
    });
    expect(result.current).toBe(false);
  });
});

describe('useWriteAccess', () => {
  const append = 'https://atomicdata.dev/properties/append';

  const inDrive = (rights: Parameters<Resource['applyHydratedValues']>[0]) => {
    const { store, add, wrapper } = setup();
    if (rights) add('atomic:drive', rights);
    else vi.spyOn(store, 'getResource').mockRejectedValue(new Error('offline'));
    const page = add('atomic:page', [[core.properties.parent, 'atomic:drive']]);

    return renderHook(() => useWriteAccess(page), { wrapper }).result;
  };

  it.each([
    ['write', [[core.properties.write, [other, me]]]],
    ['read', [[core.properties.write, [other]]]],
    [
      'append',
      [
        [core.properties.write, [other]],
        [append, [me]],
      ],
    ],
  ] as const)('is %s', async (access, rights) => {
    const result = inDrive(rights as never);
    expect(result.current).toBeUndefined();
    await waitFor(() => expect(result.current).toBe(access));
  });

  it.each([
    ['the drive is not here', undefined],
    ['the drive does not say who may write', []],
  ])('is not known when %s', async (_, rights) => {
    const result = inDrive(rights as never);
    await act(async () => {
      await new Promise(resolve => setTimeout(resolve, 10));
    });
    expect(result.current).toBeUndefined();
  });

  it('is not known for someone who is not signed in', async () => {
    const { store, add, wrapper } = setup();
    const drive = add('atomic:drive', [[core.properties.write, [other]]]);
    store.setAgent(undefined);
    const { result } = renderHook(() => useWriteAccess(drive), { wrapper });
    await act(async () => undefined);
    expect(result.current).toBeUndefined();
  });
});
