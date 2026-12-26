import { expect, it } from 'vitest';
import { framesComeFromPage } from './frameSource';

it.each([
  // The desktop app: its own node, that node in development, another server.
  ['http://localhost:9883', 'tauri://localhost', true],
  ['http://localhost:9883', 'http://tauri.localhost', true],
  ['http://localhost:9894', 'http://localhost:6747', true],
  ['https://node.example', 'tauri://localhost', true],
  // A web app on its own server, and on another one.
  ['https://node.example', 'https://node.example', false],
  ['https://node.example/', 'https://node.example', false],
  ['https://node.example', 'https://app.example', true],
])('%s for a page of %s: %s', (server, page, expected) => {
  expect(framesComeFromPage(server, page)).toBe(expected);
});
