import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { readFile } from 'node:fs/promises';
import { createMockServer } from '../../../testdata/atomic-plugins-mock/serve.mjs';
import { collectionCatalogUrl, collectionViewPrefix } from './view-catalog.mjs';

const fixtures = new URL(
  '../../../testdata/atomic-plugins-mock/views/',
  import.meta.url,
);
const digest = bytes => createHash('sha256').update(bytes).digest('hex');

test('pinned real catalog and retained modules preserve provenance and digests', async () => {
  const provenance = JSON.parse(
    await readFile(new URL('provenance.json', fixtures), 'utf8'),
  );
  assert.equal(
    provenance.repository,
    'https://github.com/ontola/atomic-plugins',
  );
  assert.match(provenance.revision, /^[0-9a-f]{40}$/);
  assert.equal(collectionViewPrefix, `/views/${provenance.revision}/`);

  for (const [file, hash] of Object.entries(provenance.files)) {
    assert.equal(digest(await readFile(new URL(file, fixtures))), hash, file);
  }

  const catalog = JSON.parse(
    await readFile(new URL('catalog.json', fixtures), 'utf8'),
  );
  assert.equal(catalog.version, 1);
  assert.deepEqual(catalog.entries.map(entry => entry.id).sort(), [
    'calendar',
    'dashboard',
    'issues',
    'kanban',
    'timer',
  ]);

  for (const entry of catalog.entries) {
    for (const release of [entry.bundle, ...(entry.releases ?? [])]) {
      assert.match(release.url, /^\.\/[a-z0-9-]+\.js$/);
      const bytes = await readFile(new URL(release.url, fixtures));
      assert.equal(
        digest(bytes),
        release.sha256,
        `${entry.id} ${release.version}`,
      );
      assert.equal(provenance.files[release.url.slice(2)], release.sha256);
    }
  }
});

test('mock serves the pinned catalog and exact module bytes with CORS', async () => {
  const server = createMockServer();
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');

  try {
    const origin = `http://127.0.0.1:${server.address().port}`;
    const url = `${origin}${collectionViewPrefix}catalog.json`;
    const response = await fetch(url);
    assert.equal(response.status, 200);
    assert.equal(response.headers.get('access-control-allow-origin'), '*');
    assert.equal(response.headers.get('cache-control'), 'no-store');
    assert.match(response.headers.get('content-type'), /application\/json/);
    const catalog = await response.json();

    for (const entry of catalog.entries) {
      for (const release of [entry.bundle, ...(entry.releases ?? [])]) {
        const module = await fetch(new URL(release.url, url));
        assert.equal(module.status, 200);
        assert.equal(module.headers.get('access-control-allow-origin'), '*');
        assert.match(module.headers.get('content-type'), /javascript/);
        assert.equal(
          digest(Buffer.from(await module.arrayBuffer())),
          release.sha256,
        );
      }
    }

    const head = await fetch(url, { method: 'HEAD' });
    assert.equal(head.status, 200);
    assert.equal(await head.text(), '');
    assert.equal((await fetch(url, { method: 'OPTIONS' })).status, 204);
    assert.equal((await fetch(url, { method: 'POST' })).status, 404);
    assert.equal(
      (await fetch(`${origin}${collectionViewPrefix}provenance.json`)).status,
      404,
    );
    assert.equal(
      (await fetch(`${origin}/integrations/catalog.json`)).status,
      200,
    );
  } finally {
    server.closeAllConnections();
    await new Promise((resolve, reject) =>
      server.close(error => (error ? reject(error) : resolve())),
    );
  }
});

test('catalog defaults stay local with integration overrides and alternate mock ports', () => {
  assert.equal(
    collectionCatalogUrl({}),
    `http://127.0.0.1:9893${collectionViewPrefix}catalog.json`,
  );
  assert.equal(
    collectionCatalogUrl({
      PLUGIN_CATALOG_URL: 'https://example.test/catalog.json',
      ATOMIC_PLUGINS_MOCK_PORT: '19893',
    }),
    `http://127.0.0.1:19893${collectionViewPrefix}catalog.json`,
  );
  assert.equal(
    collectionCatalogUrl({
      ATOMIC_VIEW_CATALOG_URL: 'https://example.test/views/catalog.json',
    }),
    'https://example.test/views/catalog.json',
  );
});
