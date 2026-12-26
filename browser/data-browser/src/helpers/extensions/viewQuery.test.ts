import { describe, expect, it, vi } from 'vitest';
import { parseViewQuery } from './viewQuery';
import { parseViewSearch, runViewSearch } from './viewSearch';

const parent = 'https://atomicdata.dev/properties/parent';

describe('parseViewQuery', () => {
  it('keeps the CollectionBuilder names a view asks with', () => {
    expect(
      parseViewQuery({
        property: parent,
        value: 'https://x.dev/table',
        filters: [{ property: 'https://x.dev/done', value: 'false' }],
        sortBy: 'https://x.dev/due',
        sortDesc: true,
        pageSize: 25,
        page: 2,
      }),
    ).toEqual({
      property: parent,
      value: 'https://x.dev/table',
      filters: [{ property: 'https://x.dev/done', value: 'false' }],
      sortBy: 'https://x.dev/due',
      sortDesc: true,
      pageSize: 25,
      page: 2,
    });
  });

  it('still takes the property/value pair apps have always sent', () => {
    expect(parseViewQuery({ property: parent, value: 'x' })).toMatchObject({
      property: parent,
      value: 'x',
      filters: [],
      page: undefined,
    });
  });

  it('refuses a query for the whole drive and oversized pages', () => {
    expect(() => parseViewQuery({})).toThrow('property or a filter');
    expect(() => parseViewQuery({ property: parent, pageSize: 101 })).toThrow(
      'pageSize',
    );
    expect(() => parseViewQuery({ property: parent, pageSize: 500 })).toThrow(
      'store.getRows gives every row',
    );
    expect(() => parseViewQuery({ property: parent, page: -1 })).toThrow(
      'page',
    );
    expect(() => parseViewQuery({ property: 'parent' })).toThrow('subject');
    expect(() =>
      parseViewQuery({
        filters: Array.from({ length: 11 }, () => ({
          property: parent,
          value: 'x',
        })),
      }),
    ).toThrow('at most 10');
  });
});

describe('parseViewSearch', () => {
  it('bounds a search', () => {
    expect(parseViewSearch({ text: 'tea' })).toEqual({
      text: 'tea',
      isA: [],
      parents: [],
      limit: 20,
    });
    // One class, or a list as `newResource` takes it.
    const plant = 'https://x.dev/class/plant';
    expect(parseViewSearch({ text: 'tea', isA: plant }).isA).toEqual([plant]);
    expect(parseViewSearch({ text: 'tea', isA: [plant] }).isA).toEqual([plant]);
    expect(() => parseViewSearch({ text: 'tea', isA: [plant, 'x'] })).toThrow(
      'isA',
    );
    expect(() => parseViewSearch({ text: 'tea', limit: 51 })).toThrow('limit');
    expect(() => parseViewSearch({ text: 'tea', isA: 'x' })).toThrow('isA');
    expect(() => parseViewSearch({})).toThrow('text');
  });

  it('finds what has any of the classes, each once', async () => {
    const byClass: Record<string, string[]> = {
      'https://x.dev/a': ['atomic:1', 'atomic:2'],
      'https://x.dev/b': ['atomic:2', 'atomic:3'],
    };
    const search = vi.fn(async (_text: string, opts: object) =>
      Object.values(
        (opts as { filters: Record<string, string> }).filters,
      ).flatMap(each => byClass[each]),
    );

    expect(
      await runViewSearch(
        { search } as never,
        parseViewSearch({ text: 'tea', isA: Object.keys(byClass) }),
      ),
    ).toEqual(['atomic:1', 'atomic:2', 'atomic:3']);

    // One class does not take all the room.
    expect(
      await runViewSearch(
        { search } as never,
        parseViewSearch({ text: 'tea', isA: Object.keys(byClass), limit: 2 }),
      ),
    ).toEqual(['atomic:1', 'atomic:2']);
    byClass['https://x.dev/b'] = ['atomic:3'];
    expect(
      await runViewSearch(
        { search } as never,
        parseViewSearch({ text: 'tea', isA: Object.keys(byClass), limit: 2 }),
      ),
    ).toEqual(['atomic:1', 'atomic:3']);
  });
});
