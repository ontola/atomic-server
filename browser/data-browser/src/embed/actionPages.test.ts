// @vitest-environment jsdom
// @wc-ignore-file
import { expect, it, vi } from 'vitest';
import { actionPages } from './actionPages';
import { readTaskDrives } from './taskDrives';

it('opens My tasks against the phone drives only for the tasks entry', async () => {
  const entry = actionPages.find(([path]) => path === '/app/my-tasks');
  expect(entry?.[1].options.component).toBeTypeOf('function');
  const call = vi
    .fn()
    .mockResolvedValue(['atomic:home', '', null, 'atomic:team']);
  expect(await readTaskDrives({ call }, '/app/settings')).toBeUndefined();
  expect(call).not.toHaveBeenCalled();
  expect(await readTaskDrives({ call }, '/app/my-tasks?scope=all')).toEqual([
    'atomic:home',
    'atomic:team',
  ]);
  expect(call).toHaveBeenCalledWith('taskDrives', []);
});

it('mounts the new drive page, the template picker, under /app/new-drive', () => {
  const entry = actionPages.find(([path]) => path === '/app/new-drive');

  expect(entry).toBeDefined();
  expect(entry![1].options.component).toBeTypeOf('function');
});

it('mounts every page once', () => {
  const all = actionPages.map(([path]) => path);

  expect(new Set(all).size).toBe(all.length);
});
