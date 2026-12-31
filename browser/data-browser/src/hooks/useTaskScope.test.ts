// @vitest-environment jsdom
// @wc-ignore-file
import { createElement, type PropsWithChildren } from 'react';
import { act, cleanup, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { TaskDrivesContext } from '../embed/taskDrives';
import { useTaskScope } from './useTaskScope';

const state = vi.hoisted(() => ({
  drive: 'atomic:work',
  welcome: undefined as string | undefined,
}));

vi.mock('@tomic/react', () => ({ useCurrentAgent: () => [undefined] }));
vi.mock('../helpers/AppSettings', () => ({
  useSettings: () => ({ drive: state.drive }),
}));
vi.mock('./useOnboardingProgress', () => ({
  onboardingKeys: { welcomeDrive: () => 'welcomeDrive' },
}));
vi.mock('./useUserSetting', () => ({
  userSettingProps: {},
  useUserSetting: () => [state.welcome],
}));

beforeEach(() => {
  localStorage.clear();
  state.welcome = undefined;
});
afterEach(cleanup);

it('gives the sidebar the choice on the page at once', () => {
  const page = renderHook(() => useTaskScope());
  const panel = renderHook(() => useTaskScope());
  expect(panel.result.current[0]).toBe('drive');

  act(() => page.result.current[1]('all'));
  expect(panel.result.current[0]).toBe('all');
  act(() => page.result.current[1]('drive'));
  expect(panel.result.current[0]).toBe('drive');
});

it('starts with all drives in the welcome drive, until something is chosen', () => {
  state.welcome = 'did:ad:work';
  const { result } = renderHook(() => useTaskScope());
  expect(result.current[0]).toBe('all');

  act(() => result.current[1]('drive'));
  expect(result.current[0]).toBe('drive');
  expect(renderHook(() => useTaskScope()).result.current[0]).toBe('drive');
});

it('starts with this drive in the app, as the list on its Home', () => {
  state.welcome = 'atomic:work';
  const { result } = renderHook(() => useTaskScope(), {
    wrapper: ({ children }: PropsWithChildren) =>
      createElement(TaskDrivesContext.Provider, { value: [] }, children),
  });
  expect(result.current[0]).toBe('drive');
});
