// @wc-ignore-file
import { describe, expect, it } from 'vitest';
import { FailedTries } from './failedTries';

const missing = (text: string, nr = 2) => [
  '1. press "Klaar": done',
  `${nr}. see "${text}": NOT there. The app shows: Geschiedenis (0)`,
];

describe('tries that fail', () => {
  it('points elsewhere when the same step fails a third time, over edits', () => {
    const tries = new FailedTries();
    expect(tries.failed('app', missing('8/10'))).toEqual({});
    tries.changed('app');
    expect(tries.failed('app', missing('8/10', 4))).toEqual({});
    tries.changed('app');
    expect(tries.failed('app', missing('8/10')).stuck).toMatch(
      /^`see "8\/10"` failed 3 times in a row.*console\.log/,
    );
  });

  it('starts over at another step, another app and a pass', () => {
    const tries = new FailedTries();
    tries.failed('app', missing('a'));
    tries.failed('app', missing('a'));
    expect(tries.failed('app', missing('b'))).toEqual({});
    tries.failed('app', missing('b'));
    expect(tries.failed('other', missing('b'))).toEqual({});
    tries.passed('app');
    expect(tries.failed('app', missing('b'))).toEqual({});
  });

  it('says so when the code is not changed in between', () => {
    const tries = new FailedTries();
    const texts = ['a', 'b', 'c', 'd', 'e'];
    const said = texts.map(text => tries.failed('app', missing(text)));
    expect(said.slice(0, 4)).toEqual([{}, {}, {}, {}]);
    expect(said[4].next).toContain('failed try 5 of the same code');
  });
});
