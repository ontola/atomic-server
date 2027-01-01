/**
 * Assigning a task to someone by email address (planning/tasks.md). Nothing
 * mails here: without an atomic.place account the app gives the link to send
 * yourself. Accepting it assigns the task, and gives access to that task only.
 */
import type { Browser, Locator, Page } from '@playwright/test';
import { contacts, core, taskSchema } from '@tomic/lib';
import { test, expect } from './fixtures';
import {
  acceptInvite,
  before,
  clickGetStartedWhenReady,
  createTableFromDialog,
  devDrive,
  editableTitle,
  FRONTEND_URL,
  expectPkarrLookupMiss,
  expectUnreadableDriveRefusals,
  getCurrentSubject,
  getDevDriveSecret,
  newDrive,
  openSubject,
  signalInProcess,
  spaUrl,
  sidebarResourceLink,
  topBarShareButton,
  useUnhostedDrive,
  waitForSynced,
} from './test-utils';

const EMAIL = 'marit@example.com';
const TASK = 'Book the venue for the offsite';

const chip = (scope: Page | Locator) => scope.getByTestId('task-invite');

/** A project board with one task on it, in the open drive. */
async function boardWithTask(page: Page) {
  await createTableFromDialog(page, {
    template: /Project tasks/,
    name: 'Team offsite',
  });
  const board = page.getByTestId('kanban-board');
  await expect(board).toBeVisible();
  const table = await getCurrentSubject(page);
  await board.getByRole('button', { name: /^Add / }).first().click();
  const input = board.getByPlaceholder(/title…$/);
  await input.fill(TASK);
  await input.press('Enter');
  await input.press('Escape');
  const card = board.getByTestId('kanban-card').filter({ hasText: TASK });
  await expect(card).toBeVisible();
  const task = (await card.getAttribute('data-kanban-card-subject'))!;
  await waitForSynced(page);

  return { table, task, card };
}

async function openAssign(page: Page, target: Locator) {
  await target.click({ button: 'right' });
  await page.getByRole('menuitem', { name: 'Assign…' }).click();

  return page.getByRole('dialog');
}

/** Fills in the address, up to the step that says what inviting does. */
async function typeAddress(dialog: Locator) {
  const field = dialog.getByLabel('Email address or Atomic ID');
  await expect(field).toBeFocused();
  await field.fill(EMAIL);
  await field.press('Enter');
  await expect(
    dialog.getByRole('heading', { name: 'Invite by email' }),
  ).toBeVisible();
}

async function chooseAddress(page: Page, target: Locator) {
  const dialog = await openAssign(page, target);
  await dialog.getByRole('button', { name: 'Invite someone else' }).click();
  await typeAddress(dialog);

  return dialog;
}

const storedTask = (page: Page, task: string) =>
  page.evaluate(async subject => {
    const resource = await window.store.fetchResourceFromServer(subject);

    return JSON.stringify(resource.getPropVals());
  }, task);

/** Confirms, and returns the link that would go to the invited person. */
async function copyLink(page: Page, dialog: Locator, button: string) {
  await dialog.getByRole('button', { name: button, exact: true }).click();
  const link = await dialog.getByTestId('task-invite-link').inputValue();
  expect(link).toContain('token=');
  await dialog.getByRole('button', { name: 'Done' }).click();
  await expect(dialog).toBeHidden();
  await waitForSynced(page);

  return link;
}

async function signedInGuest(browser: Browser) {
  const context = await browser.newContext();
  const page = await context.newPage();
  await devDrive(page);
  const secret = await getDevDriveSecret(page);
  const me = (await page.evaluate(() => window.store.getAgent()!.subject))!;

  return { context, page, secret, me };
}

const assigneesOf = (page: Page, task: string) =>
  page.evaluate(
    async ({ subject, property }) => {
      const resource = await window.store.fetchResourceFromServer(subject);

      return resource.getSubjects(property);
    },
    { subject: task, property: taskSchema.properties.assignees },
  );

async function openMyTasks(page: Page) {
  await page.getByTestId('tasks-open-page').click();
  await expect(page.getByRole('heading', { name: 'My tasks' })).toBeVisible();
}

const OLD_EMAIL = 'sam@example.com';

/** What older versions did: a Contact, and a copied link, right under the
 * private drive. Resolves to the private drive. */
const addLooseContacts = (page: Page, email: string) =>
  page.evaluate(
    async ({ address, name, contact, props }) => {
      const store = window.store;
      const parent = await store.privateDriveSubject();

      for (const value of [address, '']) {
        const loose = await store.newResource({
          parent,
          isA: contact,
          propVals: {
            [name]: value || 'Invite link',
            [props.email]: value,
            [props.invitedTo]: parent,
            [props.invitedRole]: 'write',
            [props.invitedAt]: Date.now(),
          },
        });
        await loose.save();
        store.notifyResourceManuallyCreated(loose);
      }

      return parent;
    },
    {
      address: email,
      name: core.properties.name,
      contact: contacts.classes.contact,
      props: contacts.properties,
    },
  );

/** The sidebar has nothing about contacts, and More > Contacts has them all. */
async function expectContactsInTheirTable(page: Page, privateDrive: string) {
  await openSubject(page, privateDrive);
  const sidebar = page.getByTestId('sidebar');
  // Something that does show, so an empty list is not a list still loading.
  await expect(sidebarResourceLink(page, 'Recipes')).toBeVisible();

  const nothingLoose = async () => {
    await expect(sidebar).not.toContainText('@example.com');
    await expect(sidebar).not.toContainText('Invite link');
    await expect(sidebarResourceLink(page, 'Contacts')).toHaveCount(0);
  };

  await nothingLoose();
  await page.getByTestId('sidebar-more-button').click();
  await page.getByRole('menuitem', { name: 'Contacts' }).click();
  await expect(editableTitle(page)).toHaveText('Contacts');
  const grid = page.getByRole('grid');

  for (const address of [EMAIL, OLD_EMAIL])
    await expect(
      grid.getByRole('gridcell', { name: address }).first(),
    ).toBeVisible({ timeout: 20_000 });

  await expect(grid).not.toContainText('Invite link');
  // The class is shared by everyone, so its columns are not to be changed.
  await expect(page.getByRole('button', { name: 'Add column' })).toHaveCount(0);
  await nothingLoose();
}

const addFolder = (page: Page, parent: string) =>
  page.evaluate(
    async ({ parentSubject, name }) => {
      const folder = await window.store.newResource({
        parent: parentSubject,
        isA: 'https://atomicdata.dev/classes/Folder',
        propVals: { [name]: 'Recipes' },
      });
      await folder.save();
      window.store.notifyResourceManuallyCreated(folder);
    },
    { parentSubject: parent, name: core.properties.name },
  );

test.describe('assign by email', () => {
  test.beforeEach(before);

  test('an invited person gets the task and nothing else', async ({
    page,
    browser,
    browserDiagnostics,
  }) => {
    test.slow();
    expectUnreadableDriveRefusals(browserDiagnostics);
    expectPkarrLookupMiss(browserDiagnostics);
    // Not the personal drive: a task there shows no address to anyone.
    const { driveURL: drive } = await newDrive(page);
    const { table, task, card } = await boardWithTask(page);

    const dialog = await chooseAddress(page, card);
    await expect(dialog).toContainText(
      `${EMAIL} can open and edit “${TASK}” and what is inside it.`,
    );
    await expect(dialog).toContainText('no access to the rest of the drive');
    // Choosing the address did nothing yet.
    expect(await storedTask(page, task)).not.toContain(
      taskSchema.properties.invited,
    );
    const link = await copyLink(page, dialog, 'Copy invite link');

    await expect(chip(card)).toContainText(EMAIL);
    await expect(chip(card)).toContainText('· invited');
    const stored = await storedTask(page, task);
    expect(stored).toContain(taskSchema.properties.invited);
    expect(stored).not.toContain(EMAIL);
    expect(stored).not.toContain('token=');

    const guest = await signedInGuest(browser);
    const late = await signedInGuest(browser);

    try {
      await guest.page.goto(spaUrl(link));
      await guest.page.locator('[data-test="accept-existing"]').click();
      await expect(
        guest.page.locator(`main[about="${task}"]`).first(),
      ).toBeVisible({ timeout: 30_000 });
      await expect(editableTitle(guest.page)).toHaveText(TASK);

      // The premise of this feature: the task and nothing around it.
      const access = await guest.page.evaluate(
        async subjects =>
          Promise.all(
            subjects.map(
              async s => !(await window.store.fetchResourceFromServer(s)).error,
            ),
          ),
        [task, table, drive],
      );
      expect(access).toEqual([true, false, false]);
      expect(await assigneesOf(guest.page, task)).toEqual([guest.me]);

      // The inviter sees who it is now, instead of the invite.
      await expect(chip(card)).toHaveCount(0, { timeout: 20_000 });

      // A lone task still has its done box, on its page and in My tasks.
      const main = guest.page.getByRole('main');
      await expect(
        main.getByRole('checkbox', { name: `Done ${TASK}` }),
      ).toBeVisible();

      // The panel in the sidebar starts folded.
      const panel = guest.page.getByTestId('tasks-panel');
      const mine = panel.getByRole('checkbox', { name: `Done ${TASK}` });
      await panel.locator('button[aria-expanded="false"]').click();
      await expect(mine).toBeVisible();
      await guest.page.reload();
      await expect(mine).toBeVisible({ timeout: 20_000 });
      await expect(guest.page.getByTestId('sidebar')).not.toContainText(
        /unauthorized/i,
      );

      await openMyTasks(guest.page);
      const row = main.getByTestId('issue-row').filter({ hasText: TASK });
      await expect(row).toBeVisible();
      await main.getByRole('button', { name: /^All drives\b/ }).click();
      await expect(row).toBeVisible();
      await expect(main).not.toContainText("Couldn't load tasks from");
      await row.getByRole('checkbox').click();
      await waitForSynced(guest.page);
      await expect(
        page
          .getByTestId('kanban-column')
          .filter({ hasText: 'Done' })
          .getByTestId('kanban-card')
          .filter({ hasText: TASK }),
      ).toBeVisible({ timeout: 20_000 });

      // One link, one person.
      await late.page.goto(spaUrl(link));
      await expect(
        late.page.getByText('Sorry, this invite has no usages left.'),
      ).toBeVisible({ timeout: 20_000 });
      await expect(
        late.page.locator('[data-test="accept-existing"]'),
      ).toHaveCount(0);
      expect(await assigneesOf(page, task)).toEqual([guest.me]);
    } finally {
      await guest.context.close();
      await late.context.close();
    }
  });

  test('people invited by email are in a table, not loose in the sidebar', async ({
    page,
  }) => {
    test.slow();
    const home = await addLooseContacts(page, OLD_EMAIL);
    await addFolder(page, home);
    await newDrive(page);
    const { table, task, card } = await boardWithTask(page);
    const dialog = await chooseAddress(page, card);
    await copyLink(page, dialog, 'Copy invite link');

    await expectContactsInTheirTable(page, home);

    // The invite is still known where it was made.
    await openSubject(page, table);
    await expect(chip(card)).toContainText(EMAIL);
    await openSubject(page, task);
    await topBarShareButton(page).click();
    await expect(page.locator('[data-test="share-invited"]')).toContainText(
      EMAIL,
    );
    await page.keyboard.press('Escape');

    // Rows can be edited and added like in any other table. The menu opens the
    // table from another drive too.
    await page.getByTestId('sidebar-more-button').click();
    await page.getByRole('menuitem', { name: 'Contacts' }).click();
    const cell = (row: number, column: number) =>
      page.locator(
        `[role="row"][aria-rowindex="${row}"] > [role="gridcell"][aria-colindex="${column}"]`,
      );
    await expect(cell(3, 3)).toContainText('@example.com');

    const type = async (row: number, column: number, text: string) => {
      await cell(row, column).click();
      await page.keyboard.press('Enter');
      await page.keyboard.press('ControlOrMeta+a');
      await page.keyboard.type(text);
      await page.keyboard.press('Escape');
    };

    await type(2, 2, 'Sam Jansen');
    // A contact needs an address: without one the row says it is not saved.
    await type(4, 2, 'Noor de Vries');
    const incomplete = page.locator('svg', {
      has: page.locator('title', { hasText: 'Row is incomplete' }),
    });
    await expect(incomplete).toBeVisible();
    await type(4, 3, 'noor@example.com');
    await expect(incomplete).toHaveCount(0);

    const trashed = page.getByRole('gridcell', { name: EMAIL }).first();
    await trashed.click({ button: 'right' });
    await page.getByRole('menuitem', { name: 'Move to Trash' }).click();
    await expect(trashed).toHaveCount(0);
    await waitForSynced(page);
    await page.reload();

    for (const text of ['Sam Jansen', 'Noor de Vries', 'noor@example.com'])
      await expect(
        page.getByRole('gridcell', { name: text }).first(),
      ).toBeVisible({ timeout: 20_000 });

    await expect(trashed).toHaveCount(0);
  });

  test('someone without an account is assigned when they make one', async ({
    page,
    browser,
    browserDiagnostics,
  }) => {
    test.slow();
    expectUnreadableDriveRefusals(browserDiagnostics);
    const { task, card } = await boardWithTask(page);
    const dialog = await chooseAddress(page, card);
    const link = await copyLink(page, dialog, 'Copy invite link');
    // The task is in the personal drive, where the address would be stored too.
    await expect(chip(card)).toHaveText('Invited');
    const context = await browser.newContext();
    const guest = await context.newPage();

    try {
      await guest.goto(spaUrl(link));
      await acceptInvite(guest, 'Marit Bos');
      await expect(guest.locator(`main[about="${task}"]`).first()).toBeVisible({
        timeout: 30_000,
      });
      const me = await guest.evaluate(() => window.store.getAgent()!.subject);
      expect(await assigneesOf(guest, task)).toEqual([me]);
      await expect(chip(card)).toHaveCount(0, { timeout: 20_000 });
    } finally {
      await context.close();
    }
  });

  test('someone already in the drive is assigned by opening the link', async ({
    page,
    browser,
  }) => {
    test.slow();
    const drive = (await page.evaluate(() => window.store.getDrive()))!;
    const { task, card } = await boardWithTask(page);
    await openSubject(page, drive);
    await topBarShareButton(page).click();
    await page
      .getByRole('radiogroup', {
        name: 'Role for people who join with the link',
      })
      .getByRole('radio', { name: 'Write' })
      .check();
    await page.getByRole('button', { name: 'Copy invite link' }).click();
    const driveInvite = (await page
      .locator('[data-invite-link]')
      .getAttribute('data-invite-link'))!;
    await page.keyboard.press('Escape');
    await waitForSynced(page);
    const context = await browser.newContext();
    const member = await context.newPage();

    try {
      await member.goto(spaUrl(driveInvite));
      await acceptInvite(member, 'Marit Bos');
      await expect(
        member.locator(`main[about="${drive}"]`).first(),
      ).toBeVisible({ timeout: 30_000 });
      await waitForSynced(member);

      await page.goBack();
      await expect(card).toBeVisible();
      const dialog = await chooseAddress(page, card);
      const link = await copyLink(page, dialog, 'Copy invite link');

      // The inviter's own visit assigns nobody.
      const own = await page.context().newPage();
      await own.goto(spaUrl(link));
      await expect(own.locator(`main[about="${task}"]`).first()).toBeVisible({
        timeout: 30_000,
      });
      expect(await assigneesOf(own, task)).toEqual([]);
      await own.close();
      await expect(chip(card)).toBeVisible();

      // They have access, so there is nothing to accept.
      await member.goto(spaUrl(link));
      await expect(member.locator(`main[about="${task}"]`).first()).toBeVisible(
        { timeout: 30_000 },
      );
      const me = await member.evaluate(() => window.store.getAgent()!.subject);
      expect(await assigneesOf(member, task)).toEqual([me]);
      await expect(chip(card)).toHaveCount(0, { timeout: 20_000 });
      await openMyTasks(member);
      await expect(
        member.getByTestId('issue-row').filter({ hasText: TASK }),
      ).toBeVisible();
    } finally {
      await context.close();
    }
  });

  test('reassigning by email keeps the task yours until they accept', async ({
    page,
    browser,
    browserDiagnostics,
  }) => {
    test.slow();
    expectUnreadableDriveRefusals(browserDiagnostics);
    const { task, card } = await boardWithTask(page);
    const me = (await page.evaluate(() => window.store.getAgent()!.subject))!;
    const dialog = await openAssign(page, card);
    await dialog.getByTestId('assign-person').click();
    await expect(dialog).toBeHidden();
    await waitForSynced(page);
    await openMyTasks(page);
    const mine = page
      .getByRole('main')
      .getByTestId('issue-row')
      .filter({ hasText: TASK });
    await mine.getByRole('button', { name: `Open ${TASK} menu` }).click();
    await page.getByTestId('menu-item-reassign').click();

    // Nobody else is in this drive, so it asks for an address at once.
    await typeAddress(dialog);
    await expect(dialog).toContainText('You stay assigned until they accept.');
    const link = await copyLink(page, dialog, 'Copy invite link');
    expect(await assigneesOf(page, task)).toEqual([me]);
    await expect(mine).toBeVisible();

    const guest = await signedInGuest(browser);

    try {
      await guest.page.goto(spaUrl(link));
      await guest.page.locator('[data-test="accept-existing"]').click();
      await expect(
        guest.page.locator(`main[about="${task}"]`).first(),
      ).toBeVisible({ timeout: 30_000 });
      expect(await assigneesOf(guest.page, task)).toEqual([guest.me]);
      await expect(mine).toHaveCount(0, { timeout: 20_000 });
    } finally {
      await guest.context.close();
    }
  });

  test('a cancelled invite gives access but assigns nobody', async ({
    page,
    browser,
    browserDiagnostics,
  }) => {
    test.slow();
    expectUnreadableDriveRefusals(browserDiagnostics);
    const { task, card } = await boardWithTask(page);
    let dialog = await chooseAddress(page, card);
    const link = await copyLink(page, dialog, 'Copy invite link');
    await expect(chip(card)).toBeVisible();

    dialog = await openAssign(page, card);
    await dialog.getByRole('button', { name: 'Cancel invite' }).click();
    await expect(dialog.getByTestId('assign-invited')).toHaveCount(0);
    await dialog.getByRole('button', { name: 'Cancel', exact: true }).click();
    await expect(chip(card)).toHaveCount(0);
    await waitForSynced(page);
    expect(await storedTask(page, task)).not.toContain(
      taskSchema.properties.invited,
    );

    const guest = await signedInGuest(browser);

    try {
      await guest.page.goto(spaUrl(link));
      await guest.page.locator('[data-test="accept-existing"]').click();
      await expect(
        guest.page.locator(`main[about="${task}"]`).first(),
      ).toBeVisible({ timeout: 30_000 });
      expect(await assigneesOf(guest.page, task)).toEqual([]);
    } finally {
      await guest.context.close();
    }
  });
});

test('joining a drive no server hosts assigns the task', async ({
  browser,
}) => {
  test.setTimeout(120_000);
  const ownerContext = await browser.newContext();
  const guestContext = await browser.newContext();
  await signalInProcess([ownerContext, guestContext]);
  const owner = await ownerContext.newPage();
  const guest = await guestContext.newPage();

  try {
    await devDrive(owner);
    await devDrive(guest);
    await openSubject(owner, await useUnhostedDrive(owner));
    const { task, card } = await boardWithTask(owner);
    const dialog = await chooseAddress(owner, card);
    await expect(dialog).toContainText(
      `${EMAIL} gets to edit the whole drive “On this device”`,
    );
    await expect(dialog).toContainText('Anyone with the link can join');
    const link = await copyLink(owner, dialog, 'Share the drive and copy link');
    await expect(chip(card)).toBeVisible();

    await guest.goto(spaUrl(link));
    await guest
      .getByRole('button', { name: 'Join drive', exact: true })
      .click();
    await guest
      .getByRole('button', { name: 'Open drive', exact: true })
      .click({ timeout: 45_000 });
    await expect(guest).toHaveURL(/\/app\/show\?subject=/);

    const state = (page: Page) =>
      page.evaluate(
        async ({ subject, assignees, invited }) => {
          const resource = await window.store.getResource(subject);

          return {
            assignees: resource.getSubjects(assignees),
            invited: resource.get(invited),
          };
        },
        { subject: task, ...taskSchema.properties },
      );
    // Opening the drive loads the page anew.
    await guest.waitForFunction(() => window.store?.getAgent());
    const me = await guest.evaluate(() => window.store.getAgent()!.subject);

    for (const page of [guest, owner])
      await expect
        .poll(() => state(page), { timeout: 30_000 })
        .toEqual({ assignees: [me], invited: undefined });

    await openMyTasks(guest);
    await expect(
      guest.getByTestId('issue-row').filter({ hasText: TASK }),
    ).toBeVisible();
  } finally {
    await ownerContext.close();
    await guestContext.close();
  }
});

test('contacts have a table in a personal drive no server hosts', async ({
  page,
}) => {
  test.setTimeout(120_000);
  // The hosted app: a new visitor's personal drive stays on their device.
  const origin = new URL(FRONTEND_URL).origin;
  await page.addInitScript(portalUrl => {
    Object.assign(window, { __ATOMIC_MANAGED__: { portalUrl } });
    localStorage.setItem(
      'peer-signaling-url',
      'wss://signalling.invalid/webrtc-signal',
    );
  }, origin);
  await page.route(
    url => url.origin === origin && url.pathname.startsWith('/api/'),
    route => route.fulfill({ status: 204 }),
  );
  await page.goto(`${FRONTEND_URL}/app/welcome`);
  await clickGetStartedWhenReady(page);
  await expect(sidebarResourceLink(page, 'Start here')).toBeVisible({
    timeout: 60_000,
  });

  const home = await addLooseContacts(page, OLD_EMAIL);
  await addFolder(page, home);
  expect(
    await page.evaluate(drive => window.store.isUnhostedDrive(drive), home),
  ).toBe(true);
  await openSubject(page, await useUnhostedDrive(page));
  const { card } = await boardWithTask(page);
  const dialog = await chooseAddress(page, card);
  await copyLink(page, dialog, 'Share the drive and copy link');

  await expectContactsInTheirTable(page, home);
  // Still there from this device's own copy.
  await page.reload();
  await expect(page.getByRole('gridcell', { name: EMAIL }).first()).toBeVisible(
    { timeout: 20_000 },
  );
});
