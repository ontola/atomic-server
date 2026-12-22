// @vitest-environment jsdom
import { renderHook } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import toast from 'react-hot-toast';
import { SaveQueuedError } from '@tomic/react';
import { keepQueued, useCreateAndNavigate } from './useCreateAndNavigate';

const navigate = vi.fn(async () => undefined);
const store = {
  newResource: vi.fn(),
  notifyResourceManuallyCreated: vi.fn(),
  notifyError: vi.fn(),
};

vi.mock('@tanstack/react-router', () => ({ useNavigate: () => navigate }));
vi.mock('react-hot-toast', () => ({ default: { error: vi.fn() } }));
vi.mock('@tomic/react', async importOriginal => ({
  ...(await importOriginal<typeof import('@tomic/react')>()),
  useStore: () => store,
}));

const SUBJECT = 'did:ad:newcanvas';

function create(save: () => Promise<unknown>) {
  store.newResource.mockResolvedValue({ subject: SUBJECT, save });
  const { result } = renderHook(() => useCreateAndNavigate());

  return result.current('https://example.com/Canvas', {}, { parent: 'p' });
}

describe('useCreateAndNavigate', () => {
  beforeEach(() => vi.clearAllMocks());

  it('navigates to the new resource after a successful save', async () => {
    await create(async () => undefined);

    expect(navigate).toHaveBeenCalledOnce();
    expect(toast.error).not.toHaveBeenCalled();
  });

  it('still navigates when the save is only queued (refused drive, offline)', async () => {
    await create(async () => {
      throw new SaveQueuedError();
    });

    expect(navigate).toHaveBeenCalledOnce();
    expect(store.notifyResourceManuallyCreated).toHaveBeenCalledOnce();
    expect(toast.error).not.toHaveBeenCalled();
    expect(store.notifyError).not.toHaveBeenCalled();
  });

  it('reports a real failure and does not navigate', async () => {
    const error = new Error('Unauthorized');
    await create(async () => {
      throw error;
    });

    expect(navigate).not.toHaveBeenCalled();
    expect(store.notifyError).toHaveBeenCalledWith(error);
    expect(toast.error).toHaveBeenCalledOnce();
  });

  it('lets a multi-step create continue past a queued save only', async () => {
    await expect(
      Promise.reject(new SaveQueuedError()).catch(keepQueued),
    ).resolves.toBeUndefined();
    await expect(
      Promise.reject(new Error('Unauthorized')).catch(keepQueued),
    ).rejects.toThrow('Unauthorized');
  });
});
