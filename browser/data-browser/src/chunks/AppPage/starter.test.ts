// @vitest-environment jsdom
// @wc-ignore-file
import { expect, it } from 'vitest';
import { STARTER_APP_SOURCE } from './starter';

it('shows the rows of its table, and not a saved view of it', async () => {
  const row = { subject: 'atomic:row', title: 'Item 1', get: () => 'Item 1' };
  const view = { subject: 'atomic:view', title: 'Alle tafels', get: () => {} };
  const all = [row, view];
  const store = {
    getData: async () => ({ table: 'atomic:table', rowClass: 'atomic:class' }),
    getRows: async () => [row],
    // Everything under the table, as a parent has it.
    query: async () => all.map(each => each.subject),
    getResource: async (subject: string) =>
      all.find(each => each.subject === subject),
  };
  const root = document.createElement('div');
  const open = new Function(
    `${STARTER_APP_SOURCE.replace('export async', 'return async')}`,
  )() as (context: object) => Promise<void>;
  await open({ root, store });

  expect([...root.querySelectorAll('li')].map(li => li.textContent)).toEqual([
    'Item 1',
  ]);
});
