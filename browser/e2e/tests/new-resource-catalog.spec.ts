import { test as base, expect } from '@playwright/test';
import { dataBrowser, isAtomicIdentifier } from '@tomic/lib';
import {
  before,
  fillSearchBox,
  getCurrentSubject,
  openNewResourcePage,
} from './test-utils';

// Cold drive preparation took 26 s in CI. Keep its finite budget separate
// from catalog interactions and template persistence, retaining before()'s
// discovery isolation, commit watcher, and failure-performance registration.
const test = base.extend<{ catalogReady: void }>({
  catalogReady: [
    async ({ page }, use, testInfo) => {
      await before({ page }, testInfo);
      await use();
    },
    { auto: true, timeout: 60_000 },
  ],
});

test('an article in an Atomic drive gets its own identifier', async ({
  page,
}) => {
  await openNewResourcePage(page);
  const parent = new URL(page.url()).searchParams.get('parentSubject');
  await page.getByText('Choose a class by URL', { exact: true }).click();
  await fillSearchBox(
    page,
    'Search for a class or enter a URL',
    dataBrowser.classes.article,
  );
  await page.keyboard.press('Enter');

  const title = page.getByPlaceholder('New Article');
  await title.fill('Studio notes');
  await title.press('Enter');
  await expect(page).toHaveURL(url => url.pathname === '/app/show');
  const subject = await getCurrentSubject(page);
  expect(isAtomicIdentifier(subject)).toBe(true);
  expect(subject).not.toContain('/');
  expect(subject).not.toBe(parent);
  await expect(page.getByTestId('editable-title').first()).toBeVisible();
});

test('creation catalog searches and filters templates and selects one with the keyboard', async ({
  page,
}) => {
  await page.goto(new URL('/app/new', page.url()).href);
  await expect(
    page.getByRole('heading', { name: 'Create something new' }),
  ).toBeVisible();
  const search = page.getByRole('searchbox', {
    name: 'Search templates and resource types',
  });
  await expect(
    page.getByRole('button', {
      name: 'Use Reading list template',
      exact: true,
    }),
  ).toBeVisible();
  // Its content is for developers, who come by `?template=website`.
  await expect(
    page.getByRole('button', { name: 'Use Website template', exact: true }),
  ).toHaveCount(0);
  await page.screenshot({
    path: test.info().outputPath('new-resource-desktop.png'),
    fullPage: true,
    animations: 'disabled',
  });
  await expect(search).toBeFocused();

  // A Plugin is a script and a blank Website or App is a seed for the assistant,
  // so the grid leaves them out and only a search by name brings them back.
  const startBlank = page.getByRole('region', { name: 'Start blank' });
  await expect(
    startBlank.getByRole('button', { name: 'Dashboard', exact: true }),
  ).toBeVisible();

  for (const title of ['Task', 'AI chat']) {
    await expect(
      startBlank.getByRole('button', { name: title, exact: true }),
    ).toBeVisible();
  }

  for (const title of ['Plugin', 'Website', 'App']) {
    await expect(
      startBlank.getByRole('button', { name: title, exact: true }),
    ).toHaveCount(0);
  }

  for (const title of ['Plugin', 'Website', 'App']) {
    await search.fill(title);
    await expect(
      page.getByRole('region', { name: 'Start blank' }).getByRole('button', {
        name: title,
        exact: true,
      }),
    ).toBeVisible();
  }

  for (const query of ['file', 'upload']) {
    await search.fill(query);
    await expect(
      page.getByRole('button', { name: 'Drop files or click here to upload.' }),
    ).toBeVisible();
    await expect(page.getByText(/No matches. Try another search/)).toHaveCount(
      0,
    );
  }

  await search.fill('kanban issue');
  await expect(
    page.getByRole('button', { name: 'Use Issue Tracker template' }),
  ).toBeVisible();
  await expect(
    page.getByRole('button', { name: 'Use Reading list template' }),
  ).toHaveCount(0);
  await search.fill('zz-no-such-template');
  await expect(page.getByText(/No matches. Try another search/)).toBeVisible();
  await search.fill('Reading list');
  await search.press('Enter');
  // No dialog: the table is made at once, and renamed on its page.
  await expect(page).toHaveURL(url => url.pathname === '/app/show');
  await expect(page.getByTestId('editable-title').first()).toHaveText(
    'Reading list',
  );
});

test('creation catalog creates a selected table inside a folder', async ({
  page,
}) => {
  const parent = await page.evaluate(async () => {
    const store = window.store!;
    const folder = await store.newResource({
      parent: store.getDrive(),
      isA: 'https://atomicdata.dev/classes/Folder',
      propVals: { 'https://atomicdata.dev/properties/name': 'My workspace' },
    });
    await folder.save();

    return folder.subject;
  });
  await page.goto(
    new URL(`/app/new?parentSubject=${encodeURIComponent(parent)}`, page.url())
      .href,
  );
  const search = page.getByRole('searchbox', {
    name: 'Search templates and resource types',
  });
  await search.fill('Reading list');
  await search.press('Enter');
  await expect(page).toHaveURL(url => url.pathname === '/app/show');
  const savedParent = await page.evaluate(async () => {
    const subject = new URL(location.href).searchParams.get('subject')!;

    return (
      await window.store!.fetchResourceFromServer(subject, {
        noWebSocket: true,
      })
    ).get('https://atomicdata.dev/properties/parent');
  });
  expect(savedParent).toBe(parent);
});

test('creation prompt opens the assistant and keeps the request while setting up a model', async ({
  page,
}) => {
  const parent = await page.evaluate(() => window.store!.getDrive()!);
  // A phone opens with the sidebar closed. Shrinking a desktop page that has
  // it open turns it into a drawer whose backdrop covers the page and
  // intercepts the click below, so start narrow with the sidebar closed.
  await page.setViewportSize({ width: 390, height: 844 });
  await page.evaluate(() => localStorage.setItem('sideBarOpen', 'false'));
  await page.goto(
    new URL(`/app/new?parentSubject=${encodeURIComponent(parent)}`, page.url())
      .href,
  );
  await expect(
    page.getByRole('button', { name: 'Create with assistant' }),
  ).toBeDisabled();
  const prompt = page.getByRole('textbox', {
    name: 'Describe what you want to create',
  });
  await prompt.fill('A project tracker for our volunteers');
  await page.screenshot({
    path: test.info().outputPath('new-resource-mobile.png'),
    fullPage: true,
    animations: 'disabled',
  });
  expect(
    await page.evaluate(
      () => document.documentElement.scrollWidth <= window.innerWidth,
    ),
  ).toBe(true);
  await page.getByRole('button', { name: 'Create with assistant' }).click();
  await expect(
    page.getByText('Connect a model to use AI chat', { exact: true }),
  ).toBeVisible();
  await expect(
    page
      .locator('[contenteditable="true"]')
      .filter({ hasText: 'A project tracker for our volunteers' }),
  ).toBeVisible();
});

test('website template also installs inside the selected folder', async ({
  page,
}) => {
  const parent = await page.evaluate(async () => {
    const store = window.store!;
    const folder = await store.newResource({
      parent: store.getDrive(),
      isA: 'https://atomicdata.dev/classes/Folder',
      propVals: {
        'https://atomicdata.dev/properties/name': 'Website workspace',
      },
    });
    await folder.save();

    return folder.subject;
  });
  await page.goto(
    new URL(
      `/app/new?template=website&parent=${encodeURIComponent(parent)}`,
      page.url(),
    ).href,
  );
  await page
    .getByRole('button', { name: 'Apply template', exact: true })
    .click();
  await expect(
    page.getByRole('heading', { name: 'website', exact: true, level: 1 }),
  ).toBeVisible({ timeout: 30000 });
  const actual = await page.evaluate(async () => {
    const subject = new URL(location.href).searchParams.get('subject')!;

    return (
      await window.store!.fetchResourceFromServer(subject, {
        noWebSocket: true,
      })
    ).get('https://atomicdata.dev/properties/parent');
  });
  expect(actual).toBe(parent);
});

test('search selection follows arrows, resets on edits, and clear restores the catalog', async ({
  page,
}) => {
  await page.goto(new URL('/app/new', page.url()).href);
  const search = page.getByRole('searchbox', {
    name: 'Search templates and resource types',
  });
  await expect(search).toBeFocused();
  await search.fill('list');
  const selected = page.locator('[data-creation-result][data-selected="true"]');
  // The tracker's description has the word too, and comes first in the catalog.
  await expect(selected).toContainText('Issue Tracker');
  await search.press('ArrowDown');
  await expect(selected).toContainText('Reading list');
  await expect(selected).toHaveCSS('outline-style', 'solid');
  await expect(selected).toHaveCSS('outline-width', '2px');
  await expect(
    page.getByRole('heading', { name: 'Build with AI' }),
  ).toHaveCount(0);
  await expect(
    page.getByText('Drop files or click here to upload.', { exact: true }),
  ).toHaveCount(0);
  await expect(
    page.getByText('Choose a class by URL', { exact: true }),
  ).toHaveCount(0);
  await expect(
    page.getByRole('button', { name: 'Clear search', exact: true }),
  ).toHaveCount(1);
  await search.press('ArrowDown');
  await expect(selected).toContainText('Grocery list');
  await search.press('ArrowRight');
  await expect(selected).toContainText('Guest list');
  await search.press('ArrowUp');
  await expect(selected).toContainText('Grocery list');
  await search.fill('Reading');
  await expect(selected).toContainText('Reading list');
  await page.getByRole('button', { name: 'Clear search', exact: true }).click();
  await expect(search).toHaveValue('');
  await expect(search).toBeFocused();
  await expect(
    page.getByRole('heading', { name: 'Build with AI' }),
  ).toBeVisible();
  await expect(
    page.getByText('Drop files or click here to upload.', { exact: true }),
  ).toBeVisible();
  await expect(
    page.getByText('Choose a class by URL', { exact: true }),
  ).toBeVisible();
  await expect(
    page.getByRole('button', { name: 'Ask AI', exact: true }),
  ).toHaveCount(0);
});

test('build suggestions hand a half-written request to the composer', async ({
  page,
}) => {
  await page.goto(new URL('/app/new', page.url()).href);
  const composer = page.getByRole('textbox', {
    name: 'Describe what you want to create',
  });
  const suggestions = page.getByRole('group', {
    name: 'What the assistant can build',
  });

  // These suggestions prefill the assistant alongside the blank starters.
  for (const name of ['App', 'Website', 'Dashboard', 'Custom table']) {
    await expect(
      suggestions.getByRole('button', { name, exact: true }),
    ).toBeVisible();
  }

  await suggestions.getByRole('button', { name: 'App', exact: true }).click();
  await expect(composer).toHaveValue('Build an app that ');
  await expect(composer).toBeFocused();
  // Swapping is free while nothing of the user's own is in there.
  await suggestions
    .getByRole('button', { name: 'Website', exact: true })
    .click();
  await expect(composer).toHaveValue('Build a website for ');
  // Once they write their own words the row gets out of the way, because a
  // second click would replace text the browser cannot undo.
  await composer.pressSequentially('my pottery studio');
  await expect(composer).toHaveValue('Build a website for my pottery studio');
  await expect(suggestions).toHaveCount(0);
});

test('turning AI features off takes the whole composer with it', async ({
  page,
}) => {
  await page.goto(new URL('/app/new', page.url()).href);
  await page.evaluate(() => localStorage.setItem('atomic.ai.enabled', 'false'));
  await page.reload();
  const search = page.getByRole('searchbox', {
    name: 'Search templates and resource types',
  });
  await expect(search).toBeFocused();
  await expect(
    page.getByRole('heading', { name: 'Build with AI' }),
  ).toHaveCount(0);
  await expect(
    page.getByRole('group', { name: 'What the assistant can build' }),
  ).toHaveCount(0);
  // The blank buttons and templates are not AI features, so they stay.
  await expect(
    page.getByRole('button', { name: 'Use Reading list template' }),
  ).toBeVisible();
  await search.fill('zz-no-such-template');
  await expect(page.getByText('No matches. Try another search.')).toBeVisible();
  await expect(
    page.getByRole('button', { name: 'Ask AI', exact: true }),
  ).toHaveCount(0);
});

test('mobile search hands its query to the assistant without overflowing', async ({
  page,
}) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto(new URL('/app/new', page.url()).href);
  const search = page.getByRole('searchbox', {
    name: 'Search templates and resource types',
  });
  await search.fill('A volunteer rota for our community');
  await expect(page.getByText(/No matches. Try another search/)).toBeVisible();
  await search.press('Enter');
  await expect(search).toHaveValue('A volunteer rota for our community');
  expect(
    await page.evaluate(
      () => document.documentElement.scrollWidth <= window.innerWidth,
    ),
  ).toBe(true);
  await page.getByRole('button', { name: 'Ask AI', exact: true }).click();
  await expect(
    page.getByText('Connect a model to use AI chat', { exact: true }),
  ).toBeVisible();
  await expect(
    page
      .locator('[contenteditable="true"]')
      .filter({ hasText: 'A volunteer rota for our community' }),
  ).toBeVisible();
});

for (const unhosted of [false, true]) {
  test(`switching drive on the page creates in that drive (${unhosted ? 'no server' : 'server'})`, async ({
    page,
  }) => {
    const other = await page.evaluate(async local => {
      const store = window.store!;
      const folder = await store.newResource({
        parent: store.getDrive(),
        isA: 'https://atomicdata.dev/classes/Folder',
        propVals: { 'https://atomicdata.dev/properties/name': 'Old folder' },
      });
      await folder.save();
      const drive = await store.createDrive('Other workspace', {
        personal: false,
        unhosted: local,
      });

      return { drive: drive.subject, folder: folder.subject };
    }, unhosted);
    await page.goto(
      new URL(
        `/app/new?parentSubject=${encodeURIComponent(other.folder)}`,
        page.url(),
      ).href,
    );
    const main = page.getByRole('main');
    await expect(main.getByRole('link', { name: 'Old folder' })).toBeVisible();
    const prompt = page.getByRole('textbox', {
      name: 'Describe what you want to create',
    });
    await prompt.fill('A plan for the garden');

    await main
      .getByRole('button', { name: /^Create in another drive/ })
      .click();
    await page.getByRole('menuitem', { name: /Other workspace/ }).click();

    await expect(
      main.getByRole('button', {
        name: 'Create in another drive, now Other workspace',
      }),
    ).toBeVisible();
    await expect(page).toHaveURL(
      url =>
        url.pathname === '/app/new' &&
        url.searchParams.get('parentSubject') === other.drive,
    );
    await expect(main.getByRole('link', { name: 'Old folder' })).toHaveCount(0);
    await expect(prompt).toHaveValue('A plan for the garden');

    // No class of its own: a row in the drive's task table, opened to name it.
    await main.getByRole('button', { name: 'Task', exact: true }).click();
    await expect(page).toHaveURL(url => url.pathname === '/app/show');
    await expect(page.getByTestId('editable-title').first()).toHaveText(
      'New task',
    );
    const placed = await page.evaluate(async () => {
      const store = window.store!;
      const task = await store.getResource(
        new URL(location.href).searchParams.get('subject')!,
      );
      const table = await store.getResource(
        task.get('https://atomicdata.dev/properties/parent') as string,
      );

      return table.get('https://atomicdata.dev/properties/parent');
    });
    expect(placed).toBe(other.drive);
  });
}

test('a folder in a drive that is not open names its own drive, and Task goes there', async ({
  page,
}) => {
  const other = await page.evaluate(async () => {
    const store = window.store!;
    const open = store.getDrive()!;
    const drive = await store.createDrive('Other workspace', {
      personal: false,
    });
    const folder = await store.newResource({
      parent: drive.subject,
      isA: 'https://atomicdata.dev/classes/Folder',
      propVals: { 'https://atomicdata.dev/properties/name': 'Linked folder' },
    });
    await folder.save();
    store.setDrive(open);

    return { open, drive: drive.subject, folder: folder.subject };
  });
  await page.goto(
    new URL(
      `/app/new?parentSubject=${encodeURIComponent(other.folder)}`,
      page.url(),
    ).href,
  );
  const main = page.getByRole('main');
  await expect(
    main.getByRole('button', {
      name: 'Create in another drive, now Other workspace',
    }),
  ).toBeVisible();
  await expect(main.getByRole('link', { name: 'Linked folder' })).toBeVisible();
  expect(await page.evaluate(() => window.store!.getDrive())).toBe(other.open);

  await main.getByRole('button', { name: 'Task', exact: true }).click();
  await expect(page).toHaveURL(url => url.pathname === '/app/show');
  const placed = await page.evaluate(async () => {
    const store = window.store!;
    const task = await store.getResource(
      new URL(location.href).searchParams.get('subject')!,
    );
    const table = await store.getResource(
      task.get('https://atomicdata.dev/properties/parent') as string,
    );

    return table.get('https://atomicdata.dev/properties/parent');
  });
  expect(placed).toBe(other.drive);
});
