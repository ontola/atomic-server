// @wc-ignore-file
import { expect, it } from 'vitest';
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

it('asks once for the second use, after the first try that went well', () => {
  const pass = new LastPass();
  pass.starts('app');

  expect(pass.again('app')).toContain('add one more');
  expect(pass.again('app')).toBeUndefined();
  expect(pass.again('old')).toBeUndefined();
});
