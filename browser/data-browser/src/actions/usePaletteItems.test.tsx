// @vitest-environment jsdom
import { cleanup, render, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { dataBrowser } from '@tomic/react';
import { usePaletteItems } from './usePaletteItems';
import {
  LAUNCHER_RUN_EVENT,
  LauncherRunListener,
  TASK_FROM_SEARCH,
} from '../components/LauncherBridge';

const state = vi.hoisted(() => ({
  drive: 'drive-a',
  writable: true,
  create: vi.fn(),
  createTask: vi.fn(),
  navigate: vi.fn(),
}));
vi.mock('@tomic/react', async original => ({
  ...(await original<typeof import('@tomic/react')>()),
  useResource: (subject: string) => ({ subject }),
  useCanWrite: () => state.writable,
}));
vi.mock('../helpers/AppSettings', () => ({ useSettings: () => state }));
vi.mock('../hooks/useNewTask', () => ({ useNewTask: () => state.createTask }));
vi.mock('../hooks/useNavigateWithTransition', () => ({
  useNavigateWithTransition: () => state.navigate,
}));
vi.mock('../components/forms/NewForm/useNewResourceUI', () => ({
  useNewResourceUI: () => state.create,
}));
vi.mock('./appMenuItems', () => ({
  useAppMenuItems: () => ({
    create: [{ id: 'app-new-resource', label: 'New resource' }],
    find: [{ id: 'app-settings', label: 'Open settings' }],
  }),
}));

beforeEach(() => {
  state.drive = 'drive-a';
  state.writable = true;
  state.create.mockClear();
  state.createTask.mockReset();
  state.navigate.mockClear();
});
afterEach(cleanup);

it('treats a launcher title as text and checks write access again on arrival', async () => {
  const main = render(<LauncherRunListener />);
  const run = (title: string) =>
    window.dispatchEvent(
      new CustomEvent(LAUNCHER_RUN_EVENT, { detail: TASK_FROM_SEARCH + title }),
    );
  const title = 'Review: "April" & May';
  run('   ');
  expect(state.createTask).not.toHaveBeenCalled();

  state.createTask.mockResolvedValue('atomic:new-task');
  run(`  ${title}  `);
  expect(state.createTask).toHaveBeenCalledExactlyOnceWith(title);
  await vi.waitFor(() => expect(state.navigate).toHaveBeenCalledOnce());

  state.writable = false;
  main.rerender(<LauncherRunListener />);
  run('Another task');
  expect(state.createTask).toHaveBeenCalledOnce();
});

it.each([
  ['new meeting', 'meeting'],
  ['  Nieuwe   MEETING  ', 'meeting'],
  ['nieuwe vergadering', 'meeting'],
  ['new doc', 'documentV2'],
  ['nieuw document', 'documentV2'],
  ['new table', 'table'],
  ['nieuwe map', 'folder'],
  ['new chat room', 'chatroom'],
] as const)('offers %s in the current drive', (query, type) => {
  const { result } = renderHook(() => usePaletteItems(query));
  expect(result.current).toHaveLength(1);
  expect(state.create).not.toHaveBeenCalled();
  result.current[0].onClick();
  expect(state.create).toHaveBeenCalledExactlyOnceWith(
    dataBrowser.classes[type],
    'drive-a',
  );
});

it('keeps ordinary searches and the generic New action intact', () => {
  const ids = (query: string) =>
    renderHook(() => usePaletteItems(query)).result.current.map(
      item => item.id,
    );
  expect(ids('meeting')).toEqual([]);
  expect(ids('new meeting notes')).toEqual([]);
  expect(ids('new')[0]).toBe('app-new-resource');
  expect(ids('settings')).toEqual(['app-settings']);
  expect(ids('')).toEqual([]);
});

it('resolves a desktop selection in the main window against the current writable drive', () => {
  const { result } = renderHook(() => usePaletteItems('nieuw document'));
  const detail = result.current[0].id;
  expect(detail).toBe('app-new-document');
  const run = () =>
    window.dispatchEvent(new CustomEvent(LAUNCHER_RUN_EVENT, { detail }));
  const main = render(<LauncherRunListener />);
  state.drive = 'drive-b';
  main.rerender(<LauncherRunListener />);
  run();
  expect(state.create).toHaveBeenCalledExactlyOnceWith(
    dataBrowser.classes.documentV2,
    'drive-b',
  );

  state.writable = false;
  main.rerender(<LauncherRunListener />);
  run();
  expect(state.create).toHaveBeenCalledTimes(1);
  expect(
    renderHook(() => usePaletteItems('new meeting')).result.current,
  ).toEqual([]);
});
