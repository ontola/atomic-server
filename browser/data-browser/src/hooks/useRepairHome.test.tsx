// @vitest-environment jsdom
// @wc-ignore-file
import { cleanup, renderHook, waitFor } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { useRepairHome } from './useRepairHome';

const repairHome = vi.fn();
const store = { repairHome };

vi.mock('@tomic/react', () => ({ useStore: () => store }));
vi.mock('../helpers/AppSettings', () => ({
  useSettings: () => ({ agent: { subject: 'atomic:agent' } }),
}));
vi.mock('@tomic/resource-ui/hooks/useServerConnected', () => ({
  useServerConnected: () => true,
}));

type Drives = Parameters<typeof useRepairHome>[0];
const known: Drives = {
  drives: ['atomic:home'],
  offList: ['atomic:removed'],
  loading: false,
};

afterEach(() => {
  cleanup();
  repairHome.mockReset();
  window.localStorage.clear();
});

it('repairs the home once it is known what the person removed, and only once', async () => {
  repairHome.mockResolvedValue(true);
  const { rerender } = renderHook(useRepairHome, {
    initialProps: { ...known, offList: undefined } as Drives,
  });
  rerender({ ...known, loading: true });
  expect(repairHome).not.toHaveBeenCalled();

  rerender(known);
  expect(repairHome).toHaveBeenCalledExactlyOnceWith(['atomic:removed']);
  await waitFor(() =>
    expect(localStorage.getItem('homeRepaired:atomic:agent')).toBe('true'),
  );

  cleanup();
  renderHook(useRepairHome, { initialProps: known });
  expect(repairHome).toHaveBeenCalledOnce();
});

it('tries again when the real home arrives later', async () => {
  repairHome.mockResolvedValue(false);
  const { rerender } = renderHook(useRepairHome, { initialProps: known });
  rerender({ ...known, drives: ['atomic:home', 'atomic:work'] });
  expect(repairHome).toHaveBeenCalledTimes(2);
  expect(localStorage.getItem('homeRepaired:atomic:agent')).toBeNull();
});
