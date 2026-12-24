import { describe, expect, it } from 'vitest';
import { CollectionBuilder } from './collectionBuilder.js';
import { Store } from './store.js';
import { core } from './ontologies/core.js';
import { collections } from './ontologies/collections.js';
import { formatMemberCount, lowerBoundTotal } from './collection.js';

/**
 * A server stops counting a large collection at 1000 readable members and
 * sets `totalMembersIsLowerBound`. Lists render `totalMembers` rows, so the
 * count alone would end them at row 1000.
 */

const HOME = 'https://app.example.com';
const SERVER = 'https://big.example.com';
const PARENT = `${SERVER}/folder/big`;
const PAGE_SIZE = 30;
const LIMIT = 1000;

/** A server with `members` members that counts at most `LIMIT`. */
function setup(members: number) {
  // Another origin than the home server: the collection asks it directly.
  const store = new Store({ serverUrl: HOME, connect: false });
  const pages: number[] = [];
  store.injectFetch(async input => {
    const url = new URL(String(input));
    const page = Number(url.searchParams.get('current_page') ?? 0);
    pages.push(page);
    const start = page * PAGE_SIZE;
    const onPage = Array.from(
      { length: Math.max(0, Math.min(PAGE_SIZE, members - start)) },
      (_, i) => `${SERVER}/thing/${start + i}`,
    );
    const capped = members > LIMIT;

    return new Response(
      JSON.stringify({
        '@id': url.href,
        [collections.properties.members]: onPage,
        [collections.properties.totalMembers]: Math.min(members, LIMIT),
        ...(capped && {
          [collections.properties.totalMembersIsLowerBound]: true,
        }),
      }),
      { status: 200 },
    );
  });

  const collection = new CollectionBuilder(store)
    .setProperty(core.properties.parent)
    .setValue(PARENT)
    .setPageSize(PAGE_SIZE)
    .build();

  return { collection, pages };
}

describe('a collection whose count is a lower bound', () => {
  it('reports the count and the flag', async () => {
    const { collection } = setup(1200);
    await collection.waitForReady();

    expect(collection.totalMembers).toBe(LIMIT);
    expect(collection.totalMembersIsLowerBound).toBe(true);
    expect(
      formatMemberCount(
        collection.totalMembers,
        collection.totalMembersIsLowerBound,
      ),
    ).toBe('1000+');
  });

  it('grows as a list reads past the count, and ends at the last member', async () => {
    const { collection } = setup(1200);
    await collection.waitForReady();

    // What a virtualized list does: render `totalMembers` rows, load each.
    const seen: string[] = [];

    for (let index = 0; index < collection.totalMembers; index++) {
      const member = await collection.getMemberWithIndex(index);
      if (member) seen.push(member);
    }

    expect(seen).toHaveLength(1200);
    expect(seen.at(-1)).toBe(`${SERVER}/thing/1199`);
    expect(collection.totalMembers).toBe(1200);
  });

  it('stays exact below the limit', async () => {
    const { collection } = setup(300);
    await collection.waitForReady();

    expect(collection.totalMembers).toBe(300);
    expect(collection.totalMembersIsLowerBound).toBe(false);
    expect(formatMemberCount(300, false)).toBe('300');
  });
});

describe('lowerBoundTotal', () => {
  const base = { count: LIMIT, pageSize: PAGE_SIZE, previous: LIMIT };

  it('reaches one row past a full page', () => {
    expect(lowerBoundTotal({ ...base, page: 40, membersOnPage: 30 })).toBe(
      1231,
    );
  });

  it('ends at a partial page', () => {
    expect(
      lowerBoundTotal({ ...base, page: 40, membersOnPage: 5, previous: 1231 }),
    ).toBe(1205);
  });

  it('ends an empty page at its start, not past what was known', () => {
    expect(
      lowerBoundTotal({ ...base, page: 41, membersOnPage: 0, previous: 1231 }),
    ).toBe(1230);
    expect(lowerBoundTotal({ ...base, page: 70, membersOnPage: 0 })).toBe(
      LIMIT,
    );
  });

  it('never drops below the count', () => {
    expect(
      lowerBoundTotal({ ...base, page: 0, membersOnPage: 30, previous: 0 }),
    ).toBe(LIMIT);
  });
});
