import { expect, it, vi } from 'vitest';
import type { ClientDbWorker } from './client-db.js';
import { Store, isEmbeddedVocabulary } from './store.js';
import { taskSchema } from './task-schema.js';
import { server } from './ontologies/server.js';
import { forms } from './ontologies/forms.js';

const TODO = taskSchema.tags.Todo;

function attachDatabase(
  store: Store,
  getResourcesWithSnapshots: (subjects: string[]) => Promise<unknown>,
) {
  store.setClientDb({
    isInitialized: true,
    isReady: true,
    waitForInit: async () => true,
    getResourcesWithSnapshots,
  } as unknown as ClientDbWorker);
}

it('counts the task vocabulary as embedded and a drive resource as not', () => {
  expect(isEmbeddedVocabulary(TODO)).toBe(true);

  for (const tag of Object.values(taskSchema.intervals)) {
    expect(isEmbeddedVocabulary(tag)).toBe(true);
  }

  expect(isEmbeddedVocabulary(taskSchema.properties.status)).toBe(true);
  expect(isEmbeddedVocabulary('https://atomicdata.dev/task/v1')).toBe(true);
  expect(isEmbeddedVocabulary(server.classes.installation)).toBe(true);
  expect(isEmbeddedVocabulary(server.classes.release)).toBe(true);
  expect(isEmbeddedVocabulary(forms.classes.form)).toBe(true);
  expect(isEmbeddedVocabulary(forms.properties.formFields)).toBe(true);
  expect(isEmbeddedVocabulary('did:ad:whatever')).toBe(false);
  expect(isEmbeddedVocabulary('https://atomicdata.dev/properties/name')).toBe(
    false,
  );
});

/**
 * The regression this guards: a kanban board rendered its column headings as
 * `...` past 45 seconds because nothing would ask the server for four tiny tag
 * resources until a busy client-database worker had answered first.
 */
it('asks the server for embedded vocabulary without waiting for the local database', async () => {
  const store = new Store({ serverUrl: 'https://example.com' });
  store.setServerConnected(true);

  // A local database that never answers — the shape of a worker starved by a
  // loaded machine.
  const read = vi.fn(() => new Promise<never>(() => {}));
  attachDatabase(store, read);

  const fromServer = vi
    .spyOn(store, 'fetchResourceFromServer')
    .mockImplementation(async subject => {
      const resource = store.getResourceLoading(subject, {
        allowIncomplete: true,
      });
      resource.loading = false;

      return resource;
    });

  await (
    store as unknown as {
      fetchResourceWithLocalFallback(s: string): Promise<void>;
    }
  ).fetchResourceWithLocalFallback(TODO);

  expect(fromServer).toHaveBeenCalledWith(TODO, expect.anything());
  expect(read).not.toHaveBeenCalled();
});

it('still falls back to the local path when the server refuses', async () => {
  const store = new Store({ serverUrl: 'https://example.com' });
  store.setServerConnected(true);

  const read = vi.fn(async (subjects: string[]) =>
    subjects.map(() => ({ jsonAd: null, snapshot: null })),
  );
  attachDatabase(store, read);

  vi.spyOn(store, 'fetchResourceFromServer').mockRejectedValue(
    new Error('offline'),
  );

  await (
    store as unknown as {
      fetchResourceWithLocalFallback(s: string): Promise<void>;
    }
  ).fetchResourceWithLocalFallback(TODO);

  expect(read).toHaveBeenCalledWith([TODO]);
});
