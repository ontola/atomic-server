// @vitest-environment jsdom
// @wc-ignore-file
import { expect, it, vi } from 'vitest';
import { actionPages, driveOfPath } from './actionPages';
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

it.each([
  '/app/my-tasks',
  '/app/shared-with-me',
  '/app/ontologies',
  '/app/apps',
])('mounts the full page of the sidebar panel at %s', path => {
  const entry = actionPages.find(([p]) => p === path);

  expect(entry?.[1].options.component).toBeTypeOf('function');
});

it('opens My tasks with the form for a new task when the app asks', () => {
  const entry = actionPages.find(([path]) => path === '/app/my-tasks');
  const validate = entry![1].options.validateSearch as (
    search: Record<string, unknown>,
  ) => { new?: true };

  // As `newTask` in the Flutter app's app_bottom_bar.dart writes it.
  expect(validate({ new: 'true' }).new).toBe(true);
  expect(validate({ new: true }).new).toBe(true);
  expect(validate({}).new).toBeUndefined();
});

it('mounts every page once', () => {
  const all = actionPages.map(([path]) => path);

  expect(new Set(all).size).toBe(all.length);
});

it('reads the drive from the route the app opens', () => {
  // As `panelPagePath` in the Flutter app's resource_view.dart writes it.
  expect(driveOfPath('/app/my-tasks?scope=all&drive=did%3Aad%3Adrive')).toBe(
    'did:ad:drive',
  );
  expect(driveOfPath('/app/settings')).toBeUndefined();
  expect(driveOfPath(null)).toBeUndefined();
});
