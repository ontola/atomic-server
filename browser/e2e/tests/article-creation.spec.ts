import { test, expect } from './fixtures';
import { before, getCurrentSubject, openSubject } from './test-utils';

test.beforeEach(before);

test('a child article saves under an identifier-based parent', async ({
  page,
}) => {
  const parent = await page.evaluate(async () => {
    const store = window.store;
    const drive = store.getDrive();
    if (!drive) throw new Error('The dev drive is missing');

    const article = await store.newResource({
      deferGenesis: true,
      parent: drive,
      isA: 'https://atomicdata.dev/classes/Article',
      propVals: {
        'https://atomicdata.dev/properties/name': 'Field notes',
        'https://atomicdata.dev/properties/description':
          'Notes from the field.',
      },
    });
    await article.save();

    return article.subject;
  });
  await openSubject(page, parent);
  await page
    .getByRole('heading', { name: 'Children' })
    .locator('..')
    .getByRole('button')
    .click();
  const dialog = page.getByRole('dialog');
  const title = dialog.getByLabel('Title');
  await title.fill('Quarterly field notes');
  await title.press('Enter');
  await expect(dialog).toHaveCount(0);

  await expect(page.locator('main[about]').first()).not.toHaveAttribute(
    'about',
    parent,
  );
  const subject = await getCurrentSubject(page);
  expect(subject).not.toBe(parent);
  const saved = await page.evaluate(async childSubject => {
    const article = await window.store.readServerSnapshot(childSubject);

    return {
      name: article['https://atomicdata.dev/properties/name'],
      parent: article['https://atomicdata.dev/properties/parent'],
    };
  }, subject);
  expect(saved).toEqual({ name: 'Quarterly field notes', parent });
});
