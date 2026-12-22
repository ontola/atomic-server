// @vitest-environment jsdom
// @wc-ignore-file
import { expect, it } from 'vitest';
import { actionPages, driveOfPath } from './actionPages';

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
