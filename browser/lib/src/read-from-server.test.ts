import { beforeAll, expect, it } from 'vitest';
import { AtomicError, ErrorType } from './error.js';
import { Store } from './store.js';
import { Resource } from './resource.js';
import { LoroLoader } from './loro-loader.js';
import { core } from './index.js';

beforeAll(() => LoroLoader.initializeLoro());

const snapshot = () => {
  const doc = new LoroLoader.Loro.LoroDoc();
  doc.getMap('properties').set(core.properties.name, 'Drive');

  return doc.export({ mode: 'snapshot' });
};

it('marks a resource the server answered with over HTTP', () => {
  const store = new Store({ serverUrl: 'http://localhost', connect: false });
  const resource = new Resource('did:ad:http-read');
  resource.importLoroUpdate(snapshot());
  resource.loading = false;
  store.applyIncoming({
    subject: resource.subject,
    resource,
    source: 'http-fetch',
  });
  expect(store.wasReadFromServer(resource.subject)).toBe(true);

  // A later read that failed: the cached copy is no longer the server's word.
  const failed = new Resource(resource.subject);
  failed.error = new AtomicError('Gone', ErrorType.NotFound);
  store.applyIncoming({
    subject: resource.subject,
    resource: failed,
    source: 'http-fetch',
  });
  expect(store.wasReadFromServer(resource.subject)).toBe(false);

  store.evictResource(resource.subject);
  expect(store.wasReadFromServer(resource.subject)).toBe(false);
});

it('marks a complete WebSocket GET snapshot, not a live push', () => {
  const store = new Store({ serverUrl: 'http://localhost', connect: false });
  store.applyIncoming({
    subject: 'did:ad:pushed',
    loroBytes: snapshot(),
    source: 'ws-sub-push',
  });
  expect(store.wasReadFromServer('did:ad:pushed')).toBe(false);

  store.applyIncoming({
    subject: 'did:ad:got',
    loroBytes: snapshot(),
    source: 'ws-pending-get',
    replaceLoroDocsFromRemote: true,
  });
  expect(store.wasReadFromServer('did:ad:got')).toBe(true);
});

it('does not mark a failed read or a local copy', () => {
  const store = new Store({ serverUrl: 'http://localhost', connect: false });
  const failed = new Resource('did:ad:failed');
  failed.error = new AtomicError('Not found', ErrorType.NotFound);
  store.applyIncoming({
    subject: failed.subject,
    resource: failed,
    source: 'http-fetch',
  });
  expect(store.wasReadFromServer(failed.subject)).toBe(false);

  const local = new Resource('did:ad:local');
  local.importLoroUpdate(snapshot());
  local.loading = false;
  store.applyIncoming({
    subject: local.subject,
    resource: local,
    source: 'offline-replay',
  });
  expect(store.wasReadFromServer(local.subject)).toBe(false);
});
