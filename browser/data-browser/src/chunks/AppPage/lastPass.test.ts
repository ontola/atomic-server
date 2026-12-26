// @wc-ignore-file
import { describe, expect, it } from 'vitest';
import { LastPass } from './lastPass';

const RECIPES = 'Recipes';

it('says once what nobody saw an app do, over all checks and tries', () => {
  const pass = new LastPass();
  pass.starts('app');
  pass.saw('app', [
    { table: RECIPES, did: ['add'] },
    { table: 'Items', did: [] },
  ]);

  expect(pass.note('app')).toContain(
    'changing or deleting a row of "Recipes"; adding or changing or deleting a row of "Items".',
  );
  expect(pass.note('app')).toBeUndefined();

  pass.saw('app', [
    { table: RECIPES, did: ['change'] },
    { table: 'Items', did: ['add', 'change', 'delete'] },
  ]);
  expect(pass.note('app')).toContain('try: deleting a row of "Recipes".');

  pass.saw('app', [{ table: RECIPES, did: ['delete'] }]);
  expect(pass.note('app')).toBeUndefined();
});

it('says nothing of an app that was there before the chat', () => {
  const pass = new LastPass();
  pass.saw('old', [{ table: RECIPES, did: [] }]);

  expect(pass.note('old')).toBeUndefined();
});

describe('a list that had one row at most', () => {
  const all = ['add', 'change', 'delete'] as const;
  const seen = (listed?: number, table = RECIPES) => [
    { table, did: [...all], listed },
  ];

  it('is told once for each table, in the same note', () => {
    const pass = new LastPass();
    pass.starts('app');
    pass.saw('app', [{ table: RECIPES, did: ['add'], listed: 1 }], {
      tried: true,
    });

    const note = pass.note('app');
    expect(note).toContain('Not seen yet, in any check or try: changing');
    expect(note).toContain('Never two rows in "Recipes" at once');

    // The rest of the note may still change.
    pass.saw('app', [{ table: RECIPES, did: ['change'], listed: 1 }], {
      tried: true,
    });
    expect(pass.note('app')).not.toContain('Never two rows');

    pass.saw('app', seen(1, 'Items'), { tried: true });
    expect(pass.note('app')).toContain('Never two rows in "Items" at once');
  });

  it('is nothing to tell after a try with two', () => {
    const pass = new LastPass();
    pass.starts('app');
    pass.saw('app', seen(2), { tried: true });
    pass.saw('app', seen(1), { tried: true });
    expect(pass.note('app')).toBeUndefined();
  });

  it('is told when only a check had two, and not of a table that is not listed', () => {
    const pass = new LastPass();
    pass.starts('app');
    pass.saw('app', seen(2));
    pass.saw('app', seen(1), { tried: true });
    pass.saw('app', seen(undefined, 'Scores'), { tried: true });
    expect(pass.note('app')).toMatch(/^Never two rows in "Recipes" at once/);
  });
});
