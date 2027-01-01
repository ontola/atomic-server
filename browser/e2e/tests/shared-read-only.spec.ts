/**
 * What someone sees of a drive and a page shared with them by Atomic ID, read
 * only (#3371): the path names only what they may know, and a drive they may
 * only read offers nothing to add.
 */
import { core, dataBrowser } from '@tomic/lib';
import type { Page } from '@playwright/test';
import { test, expect } from './fixtures';
import { before, devDrive, openSubject, waitForSynced } from './test-utils';

/** Where `SHOTS_3371=<dir>/<prefix>` asks for screenshots of each step. */
async function shot(page: Page, name: string) {
  const to = process.env.SHOTS_3371;

  if (to) await page.screenshot({ path: `${to}-${name}.png` });
}

test.describe('shared read only', () => {
  test.beforeEach(before);

  test('the path and the drive page show only what the reader may', async ({
    page,
    browser,
  }) => {
    test.slow();

    const guestContext = await browser.newContext({
      viewport: { width: 1440, height: 900 },
      deviceScaleFactor: 2,
    });
    const guest = await guestContext.newPage();
    // Nobody opened the page in the editor before the reader does (#3405):
    // opening it must not write anything, so the server refuses nothing.
    const refused: string[] = [];
    guest.on('console', message => {
      if (/drain failed|No write right/.test(message.text()))
        refused.push(message.text());
    });
    await devDrive(guest);
    const guestId = await guest.evaluate(async name => {
      const home = await window.store.getResource(window.store.getDrive()!);
      await home.set(name, 'Household');
      await home.save();

      return window.store.getAgent()!.subject!;
    }, core.properties.name);
    await waitForSynced(guest);

    const made = await page.evaluate(
      async ({ p, folder, document, reader }) => {
        const store = window.store;
        const own = await store.getResource(store.getDrive()!);
        await own.set(p.name, 'Owner drive');
        await own.save();

        const make = async (
          parent: string,
          isA: string,
          name: string,
          readers: string[] = [],
        ) => {
          const r = await store.newResource({
            parent,
            isA,
            propVals: { [p.name]: name },
          });
          if (readers.length) r.push(p.read, readers, true);
          await r.save();

          return r.subject;
        };

        const team = await store.createDrive('Team', { personal: false });
        team.push(p.read, [reader], true);
        await team.save();
        await make(team.subject, document, 'Agenda');

        const folderSubject = await make(own.subject, folder, 'Archive');
        const plans = await make(folderSubject, document, 'Plans', [reader]);
        const secret = await make(own.subject, document, 'Secret');

        return { team: team.subject, plans, secret };
      },
      {
        p: core.properties,
        folder: dataBrowser.classes.folder,
        document: dataBrowser.classes.documentV2,
        reader: guestId,
      },
    );
    await waitForSynced(page);
    const crumbs = guest.getByRole('navigation', { name: 'Breadcrumbs' });

    // A page in a drive the reader cannot open: its own name, not the drive's
    // id, and not the drive they have open.
    await openSubject(guest, made.plans);
    await expect(guest.getByRole('heading', { name: 'Plans' })).toBeVisible({
      timeout: 20_000,
    });
    await guest.waitForTimeout(1_500);
    await shot(guest, 'page-in-unreadable-drive');
    // The body shows, read only.
    await expect(guest.locator('#document-editor')).toHaveAttribute(
      'aria-readonly',
      'true',
    );
    expect
      .soft(
        await guest.evaluate(
          subject => window.store.outbox.hasPending(subject),
          made.plans,
        ),
        'opening the page queued a write',
      )
      .toBe(false);
    await expect.soft(crumbs).not.toContainText('atomic:');
    await expect.soft(crumbs).not.toContainText('did:ad:');
    await expect.soft(crumbs).not.toContainText('Household');

    // A page they may not read at all.
    await openSubject(guest, made.secret);
    await guest.waitForTimeout(1_500);
    await shot(guest, 'unreadable-page');
    await expect.soft(crumbs).not.toContainText('Household');

    // A drive they may only read.
    await openSubject(guest, made.team);
    const main = guest.getByRole('main');
    await expect(main.getByRole('heading', { name: 'Team' })).toBeVisible({
      timeout: 20_000,
    });
    await expect(main.getByText('Agenda').first()).toBeVisible({
      timeout: 20_000,
    });
    await guest.waitForTimeout(1_500);
    await shot(guest, 'read-only-drive');
    await expect.soft(main.getByTestId('drive-new-button')).toHaveCount(0);
    await expect
      .soft(main.getByRole('button', { name: 'Add description' }))
      .toHaveCount(0);
    await expect.soft(main.getByText('Server not found yet')).toHaveCount(0);

    await guest.setViewportSize({ width: 390, height: 844 });
    await guest.waitForTimeout(1_000);
    await shot(guest, 'read-only-drive-mobile');

    expect(refused, 'writes the server refused').toEqual([]);

    await guestContext.close();
  });
});
