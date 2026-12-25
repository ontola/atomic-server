// Writes `src/browser-names.txt`: every name a real browser knows, so that
// `app check` can tell "the check's stub lacks this" from "the author made a
// typo". Run with a recent Playwright Chromium when browsers have moved on:
//
//   node plugin-runtime/tools/browser-names.mjs
//
// One name per line: `window NAME` for a global, `member NAME` for a property
// of any web interface, `js PATH` for a property of a JavaScript built-in.
import { createRequire } from 'node:module';
import { writeFileSync } from 'node:fs';

const { chromium } = createRequire(import.meta.url)('playwright');
const browser = await chromium.launch();
const page = await browser.newPage();
// A secure context, or a part of the platform is missing.
await page.route('https://names.test/', route =>
  route.fulfill({ contentType: 'text/html', body: '<!doctype html>' }),
);
await page.goto('https://names.test/');

const names = await page.evaluate(() => {
  const BUILT_IN = [
    'Object', 'Function', 'Array', 'String', 'Number', 'Boolean', 'Symbol',
    'BigInt', 'Date', 'RegExp', 'Promise', 'Map', 'Set', 'WeakMap', 'WeakSet',
    'WeakRef', 'Error', 'ArrayBuffer', 'Uint8Array', 'Math', 'JSON', 'Reflect',
    'Atomics', 'Iterator',
    // Web interfaces the plugin runtime has a version of (`web.js`).
    'URL', 'URLSearchParams', 'TextEncoder', 'TextDecoder', 'AbortController',
    'AbortSignal', 'DOMException',
  ];
  const OBJECTS = ['crypto', 'performance', 'console'];
  const found = new Set();
  const own = object =>
    Object.getOwnPropertyNames(object).filter(name => /^[\w$]+$/.test(name));

  for (let at = window; at; at = Object.getPrototypeOf(at))
    for (const name of own(at)) found.add(`window ${name}`);

  for (const name of BUILT_IN) {
    const value = window[name];
    if (value === undefined) continue;
    for (const key of own(value)) found.add(`js ${name}.${key}`);
    for (const key of own(value.prototype ?? {}))
      found.add(`js ${name}.prototype.${key}`);
  }

  for (const name of OBJECTS)
    for (let at = window[name]; at && at !== Object.prototype; at = Object.getPrototypeOf(at))
      for (const key of own(at)) found.add(`js ${name}.${key}`);

  for (const name of own(window)) {
    if (BUILT_IN.includes(name) || typeof window[name] !== 'function') continue;
    for (const object of [window[name], window[name].prototype ?? {}])
      for (const key of own(object)) found.add(`member ${key}`);
  }

  return [...found].sort();
});
await browser.close();
writeFileSync(
  new URL('../src/browser-names.txt', import.meta.url),
  `${names.join('\n')}\n`,
);
console.log(`${names.length} names`);
