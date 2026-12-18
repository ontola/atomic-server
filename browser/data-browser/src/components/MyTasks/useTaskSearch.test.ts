// @vitest-environment jsdom
// @wc-ignore-file
import { cleanup, renderHook } from '@testing-library/react';
import { core, dataBrowser, Resource, useResources } from '@tomic/react';
import { LoroDoc } from 'loro-crdt';
import { afterEach, expect, it, vi } from 'vitest';
import { useTaskSearch } from './useTaskSearch';

const sources = new Map<string, Resource>();
const { name, description, parent, isA } = core.properties;
const { about } = dataBrowser.properties;

vi.mock('loro-crdt', () => import('loro-crdt/nodejs'));
vi.mock('@tomic/react', async importOriginal => ({
  ...(await importOriginal<typeof import('@tomic/react')>()),
  useResources: vi.fn(() => sources),
  useLoroReady: () => true,
}));

afterEach(() => {
  cleanup();
  sources.clear();
  vi.clearAllMocks();
});

function row(subject: string, values: Record<string, string | string[]>) {
  const resource = new Resource(subject);
  resource.applyHydratedValues(Object.entries(values));
  resource.loading = false;

  return resource;
}

it('returns the original list and requests no parents for blank searches', () => {
  const assigned = [row('atomic:task', { [parent]: 'atomic:project' })];
  const { result } = renderHook(() => useTaskSearch(assigned, '   '));
  expect(result.current).toBe(assigned);
  expect(vi.mocked(useResources).mock.calls.flat()).toEqual([[], []]);
});

it('matches words across names, descriptions and shared project titles in list order', () => {
  const project = row('atomic:project', { [name]: 'Travel' });
  sources.set(project.subject, project);
  const first = row('atomic:first', {
    [name]: 'Train',
    [parent]: project.subject,
  });
  const second = row('atomic:second', {
    [description]: 'Book a train',
    [parent]: project.subject,
  });
  const assigned = [second, first, row('atomic:other', { [name]: 'Train' })];
  const { result } = renderHook(() =>
    useTaskSearch(assigned, ' TRAIN  travel '),
  );
  expect(result.current).toEqual([second, first]);
  expect(useResources).toHaveBeenCalledWith([project.subject]);
});

it('finds only the assigned message on a page and the title of its target', () => {
  const target = row('atomic:document', { [name]: 'Roadmap' });
  const page = row('atomic:page', { [about]: target.subject });
  const key = '19b0f3a8c00-0a1b2c3d';
  const read = vi
    .spyOn(page, 'getChatLogEntry')
    .mockReturnValue({ a: 'author', c: 1, t: 'Schedule demo' });
  sources.set(page.subject, page);
  sources.set(target.subject, target);
  const assigned = [row('atomic:task', { [about]: `${page.subject}#${key}` })];
  const { result, rerender } = renderHook(
    (query: string) => useTaskSearch(assigned, query),
    { initialProps: 'roadmap demo' },
  );
  expect(result.current).toEqual(assigned);
  expect(read).toHaveBeenCalledWith(key);
  expect(useResources).toHaveBeenCalledWith([target.subject]);
  rerender('author');
  expect(result.current).toEqual([]);
  expect(read).toHaveBeenCalledTimes(1);
});

it('reads a shared document once and matches only the right checklist line', () => {
  const document = row('atomic:doc', {
    [isA]: [dataBrowser.classes.documentV2],
    [name]: 'Planning',
  });
  sources.set(document.subject, document);
  const doc = new LoroDoc();
  const body = doc.getMap('doc');
  body.set(
    'children',
    ['Book', 'Call', 'Unassigned'].map(text => ({
      nodeName: 'taskItem',
      attributes: { task: `did:ad:${text}` },
      children: [{ children: [text] }],
    })),
  );
  const read = vi.spyOn(document, 'getLoroDoc').mockReturnValue(doc);
  const assigned = ['Book', 'Call'].map(text =>
    row(`atomic:${text}`, { [about]: document.subject }),
  );
  const { result, rerender } = renderHook(
    (query: string) => useTaskSearch(assigned, query),
    { initialProps: 'planning call' },
  );
  expect(result.current).toEqual([assigned[1]]);
  rerender('unassigned');
  expect(result.current).toEqual([]);
  expect(read).toHaveBeenCalledTimes(1);
});
