// @vitest-environment jsdom
// @wc-ignore-file
import { cleanup, renderHook } from '@testing-library/react';
import { core, type Resource } from '@tomic/react';
import { afterEach, expect, it, vi } from 'vitest';
import { useAddToOntology } from './useAddToOntology';

let canBatchLocalSaves = true;
const drive = 'atomic:drive';
const ontology = 'atomic:ontology';
const previousClass = 'atomic:existing-class';
const newClass = 'atomic:new-class';
const preview = {
  subject: ontology,
  props: { classes: [] },
  set: vi.fn(),
  save: vi.fn(),
};
const loaded = {
  subject: ontology,
  props: { classes: [previousClass] },
  set: vi.fn(),
  save: vi.fn(),
};
const getResource = vi.fn(async (id: string) =>
  id === ontology ? loaded : { title: id },
);

const saveResources = vi.fn(
  async (resources: Resource[], options: { localFirst?: boolean }) => {
    await Promise.all(resources.map(resource => resource.save(options)));
  },
);

vi.mock('@tomic/react', async importOriginal => ({
  ...(await importOriginal<typeof import('@tomic/react')>()),
  useStore: () => ({ getResource, canBatchLocalSaves, saveResources }),
  useResource: (id: string) =>
    id === drive ? { props: { defaultOntology: ontology } } : preview,
}));
vi.mock('../helpers/AppSettings', () => ({ useSettings: () => ({ drive }) }));

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
  canBatchLocalSaves = true;
});

it('adds a row class to the loaded ontology, preserving classes omitted by the preview', async () => {
  const row = {
    subject: newClass,
    get: () => ontology,
    set: vi.fn(),
    save: vi.fn(),
    hasClasses: (id: string) => id === core.classes.class,
  } as unknown as Resource;
  const { result } = renderHook(() => useAddToOntology());
  await result.current(row, { localFirst: true });

  expect(saveResources).toHaveBeenCalledWith([row, loaded], {
    localFirst: true,
  });
  expect(row.set).not.toHaveBeenCalled();
  expect(row.save).toHaveBeenCalledWith({ localFirst: true });
  expect(loaded.set).toHaveBeenCalledWith(core.properties.classes, [
    previousClass,
    newClass,
  ]);
  expect(loaded.save).toHaveBeenCalledWith({ localFirst: true });
  expect(preview.set).not.toHaveBeenCalled();
});

it('keeps the original ontology when saving the new class to a server fails', async () => {
  canBatchLocalSaves = false;
  const row = {
    subject: newClass,
    get: () => ontology,
    hasClasses: () => true,
    save: vi.fn().mockRejectedValue(new Error('Class save refused')),
  } as unknown as Resource;
  const { result } = renderHook(() => useAddToOntology());
  await expect(result.current(row, { localFirst: true })).rejects.toThrow(
    'Class save refused',
  );
  expect(loaded.set).not.toHaveBeenCalled();
  expect(loaded.save).not.toHaveBeenCalled();
  expect(saveResources).not.toHaveBeenCalled();
});
