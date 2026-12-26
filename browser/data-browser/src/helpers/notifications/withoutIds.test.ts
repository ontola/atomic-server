import { describe, it, expect } from 'vitest';
import { itemName, withoutIds } from './withoutIds';

const ADA = 'atomic:agent:QmfpRIBnx7+/_-Zk0VqYt5oWc3uJd8sLhEa1GiNb2M4=';
const BOB = 'atomic:agent:BoblRIBnx7Zk0VqYt5oWc3uJd8sLhEa1GiNb2M4aaaa=';
const ITEM = `atomic:${'aB3_-'.repeat(17)}x==`;

const title = (text: string, ada?: string) =>
  withoutIds(text, [[ADA, ada]], 'Someone', 'an item');

describe('withoutIds', () => {
  it('names the agent it knows, and only that one', () => {
    expect(title(`${ADA} assigned you something in Plan`, 'Ada')).toBe(
      'Ada assigned you something in Plan',
    );
    expect(title(`${ADA} and ${BOB} commented`, 'Ada')).toBe(
      'Ada and Someone commented',
    );
  });

  it('falls back to someone', () => {
    expect(title(`${ADA} commented on Plan`)).toBe('Someone commented on Plan');
  });

  it('knows both spellings of an id', () => {
    const legacy = ADA.replace('atomic:', 'did:ad:');
    expect(title(`By ${legacy}`, 'Ada')).toBe('By Ada');
  });

  it('keeps the punctuation around an id', () => {
    expect(title(`${ADA}: hello (${ITEM}).`, 'Ada')).toBe(
      'Ada: hello (an item).',
    );
    expect(title(`Did you see ${ITEM}?`)).toBe('Did you see an item?');
  });

  it('takes the query and entry key along with the id', () => {
    expect(title(`${ITEM}?drive=${ITEM}: ${ITEM}#k1`)).toBe('an item: an item');
  });

  it('replaces only agents without a word for an item', () => {
    expect(withoutIds(`${ADA}: see ${ITEM}`, [], 'Someone')).toBe(
      `Someone: see ${ITEM}`,
    );
  });

  it.each([
    'Ada mentioned you in Plan',
    'The atomic:place launch',
    `https://atomic.place/${ITEM}`,
    `[@id="${ADA}" label="Ada"] hi`,
    `[Ada](${ADA})`,
  ])('leaves %j alone', text => {
    expect(title(text)).toBe(text);
  });
});

describe('itemName', () => {
  it('keeps a real title', () => {
    expect(itemName('Plan', ITEM)).toBe('Plan');
  });

  it.each([
    [undefined, ITEM],
    ['', ITEM],
    [ITEM, ITEM],
    [`${ITEM.slice(0, 40)}...`, ITEM],
    ['https://x.dev/a', 'https://x.dev/a'],
    ['x.dev/a', 'https://x.dev/a'],
  ])('has no name for %j', (text, subject) => {
    expect(itemName(text, subject)).toBeUndefined();
  });
});
