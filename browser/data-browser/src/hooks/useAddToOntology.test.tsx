// @vitest-environment jsdom
// @wc-ignore-file
import { cleanup, renderHook } from '@testing-library/react';
import { core, type Resource } from '@tomic/react';
import { afterEach, expect, it, vi } from 'vitest';
import { useAddToOntology } from './useAddToOntology';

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
const loadedDrive = { props: { defaultOntology: ontology } };
let renderedDrive: { props: { defaultOntology?: string } } = loadedDrive;
const getResource = vi.fn(async (id: string) => {
  if (id === ontology) return loaded;

  return id === drive ? loadedDrive : { title: id };
});
const store = { getResource };

vi.mock('@tomic/react', async importOriginal => ({
  ...(await importOriginal<typeof import('@tomic/react')>()),
  useStore: () => store,
  useResource: (id: string) =>
    id === drive ? renderedDrive : { ...preview, subject: id },
}));
vi.mock('../helpers/AppSettings', () => ({ useSettings: () => ({ drive }) }));

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
  renderedDrive = loadedDrive;
});

const newRowClass = () =>
  ({
    subject: newClass,
    get: () => ontology,
    set: vi.fn(),
    save: vi.fn(),
    hasClasses: (id: string) => id === core.classes.class,
  }) as unknown as Resource;

it('adds a row class to the loaded ontology, preserving classes omitted by the preview', async () => {
  const row = newRowClass();
  const { result } = renderHook(() => useAddToOntology());
  await result.current(row);

  expect(loaded.set).toHaveBeenCalledWith(core.properties.classes, [
    previousClass,
    newClass,
  ]);
  expect(loaded.save).toHaveBeenCalledOnce();
  expect(preview.set).not.toHaveBeenCalled();
});

it('finds the ontology of a drive that was not loaded when it rendered', async () => {
  renderedDrive = { props: {} };
  const row = newRowClass();
  const { result, rerender } = renderHook(() => useAddToOntology());
  const first = result.current;
  await first(row);

  expect(row.set).toHaveBeenCalledWith(core.properties.parent, ontology);
  expect(loaded.set).toHaveBeenCalledWith(core.properties.classes, [
    previousClass,
    newClass,
  ]);

  // The drive arriving does not make a new callback.
  renderedDrive = loadedDrive;
  rerender();
  expect(result.current).toBe(first);
});
