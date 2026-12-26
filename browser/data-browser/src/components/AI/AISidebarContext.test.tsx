// @vitest-environment jsdom
// @wc-ignore-file
import { afterEach, expect, it, vi } from 'vitest';
import { StrictMode, type PropsWithChildren } from 'react';
import { act, cleanup, renderHook } from '@testing-library/react';
import { setActionsHost } from '../../embed/hostActions';
import { RightPanelProvider } from '../RightPanel/RightPanelContext';
import { AISidebarContextProvider, useAISidebar } from './AISidebarContext';

const state = vi.hoisted(() => ({ agent: 'atomic:agent:me' }));

vi.mock('../../helpers/AppSettings', () => ({
  useSettings: () => ({
    agent: { subject: state.agent },
    setSideBarLocked: () => {},
  }),
}));
vi.mock('../../hooks/useMediaQuery', () => ({ useMediaQuery: () => false }));
vi.mock('../RightPanel/useMobilePanelHistory', () => ({
  useMobilePanelHistory: () => {},
}));

afterEach(() => {
  cleanup();
  sessionStorage.clear();
  state.agent = 'atomic:agent:me';
  setActionsHost(undefined);
});

const wrapper = ({ children }: PropsWithChildren) => (
  <StrictMode>
    <RightPanelProvider scope='drive'>
      <AISidebarContextProvider>{children}</AISidebarContextProvider>
    </RightPanelProvider>
  </StrictMode>
);

const start = () => renderHook(() => useAISidebar(), { wrapper }).result;

/** A reload drops the page without running any cleanup of React. */
function reload() {
  const kept = { ...sessionStorage };
  cleanup();
  Object.entries(kept).forEach(([k, v]) => sessionStorage.setItem(k, v));

  return start();
}

it('starts with the panel closed', () => {
  const sidebar = start();
  expect(sidebar.current.isOpen).toBe(false);
  expect(sidebar.current.pendingChat).toBeUndefined();
});

it('reopens the chat of the side panel after a reload, for the same agent', () => {
  const sidebar = start();
  act(() => sidebar.current.setIsOpen(true));
  // What the panel does once a chat is saved.
  act(() => sidebar.current.rememberOpenChat('atomic:chat'));
  const again = reload();
  expect(again.current.isOpen).toBe(true);
  expect(again.current.pendingChat).toEqual({
    subject: 'atomic:chat',
    reopened: true,
  });

  state.agent = 'atomic:agent:other';
  expect(reload().current.isOpen).toBe(false);
});

it.each<[string, (sidebar: ReturnType<typeof useAISidebar>) => void]>([
  ['closing the panel', s => s.setIsOpen(false)],
  ['a new chat', s => s.openChat()],
  ['a new question', s => s.askAI({ prompt: 'Hello' })],
])('does not reopen a chat after %s', (_what, leave) => {
  const sidebar = start();
  act(() => sidebar.current.openChat('atomic:chat'));
  act(() => leave(sidebar.current));
  const again = reload();
  expect(again.current.isOpen).toBe(false);
  expect(again.current.pendingChat).toBeUndefined();
});

it('hands an ask to the Flutter app, where the page has no sidebar', () => {
  const call = vi.fn().mockResolvedValue(true);
  setActionsHost({ call });
  const { result } = renderHook(() => useAISidebar());

  result.current.askAI({
    prompt: 'Change the board to 4x4',
    context: [{ type: 'atomic-resource', id: '1', subject: 'atomic:app' }],
  });

  expect(call).toHaveBeenCalledWith('askAssistant', [
    'Change the board to 4x4',
    'atomic:app',
  ]);
});
