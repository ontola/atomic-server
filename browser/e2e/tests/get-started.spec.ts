import { test as journeyTest, expect, type Page } from './fixtures';
import {
  FRONTEND_URL,
  clickGetStartedWhenReady,
  currentDialog,
  devDrive,
  getDevDriveSecret,
  openNewSubjectWindow,
  signInJourney,
  editableTitle,
  sideBarDriveSwitcher,
  waitForSynced,
} from './test-utils';

// The Dec 7 CI traces spent 42–50 s creating the workspace after a cold
// 8–14 s startup. That exhausted the 60 s body budget before sidebar/share
// assertions could run. Keep preparation finite and independent of that budget;
// the actual onboarding journey below still measures the complete flow.
const test = journeyTest.extend<{ workspacePage: Page }>({
  workspacePage: [
    async ({ page }, use) => {
      await page.goto(`${FRONTEND_URL}/app/welcome`);
      await clickGetStartedWhenReady(page);
      await expect(editableTitle(page)).toHaveText('Start here', {
        timeout: 60_000,
      });
      await use(page);
    },
    { timeout: 90_000 },
  ],
});

journeyTest(
  'opens a complete workspace before delivery and syncs it after reload',
  async ({ page }) => {
    journeyTest.setTimeout(120_000);
    await page.goto(`${FRONTEND_URL}/app/welcome`);
    await page.waitForFunction(() => !!window.store);
    // Keep the socket online and hold outgoing commits until reload.
    await page.evaluate(() => {
      window.store.postCommit = () => new Promise(() => {});
    });
    await clickGetStartedWhenReady(page);
    await expect(editableTitle(page)).toHaveText('Start here', {
      timeout: 60_000,
    });
    await expect(
      page
        .getByText('There is nothing you have to do.', { exact: false })
        .first(),
    ).toBeVisible();

    const rows = await page.evaluate(() => {
      const expected = [
        'My drive',
        'Welcome to Atomic',
        'Start here',
        'Tasks',
        'Sketch',
        'Example task 1',
      ];

      return [...window.store.resources.values()].flatMap(resource => {
        const name = resource.get('https://atomicdata.dev/properties/name');

        return typeof name === 'string' && expected.includes(name)
          ? [{ subject: resource.subject, name }]
          : [];
      });
    });
    expect(rows).toHaveLength(6);
    await page.reload();
    await expect(editableTitle(page)).toHaveText('Start here');
    await waitForSynced(page, 60_000);
    const remoteNames = await page.evaluate(
      resources =>
        Promise.all(
          resources.map(async ({ subject }) => {
            const resource = await window.store.fetchResourceFromServer(
              subject,
              { noWebSocket: true },
            );
            if (resource.error) throw resource.error;

            return resource.get('https://atomicdata.dev/properties/name');
          }),
        ),
      rows,
    );
    expect(remoteNames).toEqual(rows.map(row => row.name));
  },
);

const mobileTest = test.extend({
  viewport: { width: 390, height: 844 },
});

const deniedClipboardTest = test.extend({
  page: async ({ page }, use) => {
    // Install before workspace preparation, including its first navigation.
    // Safari and embedded browsers reject writeText.
    await page.addInitScript(() => {
      Object.defineProperty(navigator, 'clipboard', {
        value: {
          writeText: () => Promise.reject(new Error('NotAllowedError')),
        },
        configurable: true,
      });
    });
    await use(page);
  },
});

/**
 * A new visitor starts without an account: one tap makes a real identity on
 * this device, with its own drive, and opens it.
 */
journeyTest(
  'Get started opens a workspace of your own, without an account',
  signInJourney,
  async ({ page }) => {
    await page.goto(`${FRONTEND_URL}/app/welcome`);
    await expect(page.getByRole('button', { name: 'Sign in' })).toBeVisible();
    await clickGetStartedWhenReady(page);
    await expect(page).not.toHaveURL(/\/app\/welcome/, { timeout: 60_000 });

    // They land on the Start here document of the ready-made drive, with the
    // Getting started panel in the sidebar and the document as its first row.
    await expect(editableTitle(page)).toHaveText('Start here', {
      timeout: 30_000,
    });
    await expect(
      page.getByText('There is nothing you have to do'),
    ).toBeVisible();
    // The welcome is prose: no checkboxes to tick.
    await expect(page.getByRole('checkbox')).toHaveCount(0);
    // Arriving is not an invitation to rename: the title is not being edited.
    await expect(
      page.locator('[data-testid="editable-title"]:focus'),
    ).toHaveCount(0);
    const panel = page.getByTestId('getting-started');
    await expect(panel).toBeVisible({ timeout: 30_000 });
    await expect(panel).toContainText('Getting started');
    await expect(panel).toContainText('0 of 4');

    for (const step of [
      'Name your drive',
      'Make something',
      'Invite someone',
      'Connect a device',
    ]) {
      await expect(panel.getByText(step, { exact: true })).toBeVisible();
    }

    // AI belongs to Next steps, once the four basics are done.
    await expect(
      panel.getByRole('button', { name: 'Talk to the AI', exact: true }),
    ).toHaveCount(0);

    // Every step can be started right away.
    await expect(
      panel.getByRole('button', { name: 'Invite someone' }),
    ).toBeEnabled();
    await expect(
      page
        .getByTestId('sidebar')
        .getByRole('button', { name: 'Start here' })
        .first(),
    ).toBeVisible();
    const items = page.locator('[data-sidebar-id]');
    await expect(items).toHaveText(['Start here', 'Tasks', 'Sketch']);

    // Not a disposable guest: the agent has a personal drive of its own.
    await expect
      .poll(
        () =>
          page.evaluate(async () => {
            const store = window.store;
            const agent = store.getAgent();
            if (!agent?.subject) return undefined;

            const home = await agent.privateDriveSubject();
            const agentResource = await store.getResource(agent.subject);

            return {
              hasHome: !!agentResource.get(
                'https://atomicdata.dev/properties/personalDrive',
              ),
              // This server is a normal node, so the identity and its home
              // live on it. Unhosted is for node-less origins (unit tests).
              unhosted:
                store.isUnhostedDrive(agent.subject) ||
                store.isUnhostedDrive(home),
            };
          }),
        { timeout: 30_000 },
      )
      .toEqual({ hasHome: true, unhosted: false });

    // The same identity survives a reload.
    const subject = await page.evaluate(() => window.store.getAgent()?.subject);
    await page.reload();
    await expect
      .poll(() => page.evaluate(() => window.store.getAgent()?.subject), {
        timeout: 30_000,
      })
      .toBe(subject);
    await expect(page).not.toHaveURL(/\/app\/welcome/);
    await expect(
      page.getByText('There is nothing you have to do'),
    ).toBeVisible();
  },
);

test('The Getting started sidebar panel is open, folds away and opens again, also after a reload', async ({
  workspacePage: page,
}) => {
  const panel = page.getByTestId('getting-started');
  await expect(panel).toBeVisible({ timeout: 60_000 });
  await page.keyboard.press('Escape');

  const fold = panel.getByRole('button', {
    name: /Collapse Getting started/,
  });
  await fold.click();
  await expect(panel.getByText('Name your drive')).toBeHidden();
  await expect(panel).toContainText('0 of 4');

  await page.reload();
  await expect(editableTitle(page)).toHaveText('Start here', {
    timeout: 30_000,
  });
  // The panel needs the drive's rights and the agent's drive list before it
  // shows, so it arrives after the title. Wait for it folded, not for its
  // absence, or "hidden" passes before the panel has even rendered.
  const expand = panel.getByRole('button', {
    name: /Expand Getting started/,
  });
  await expect(expand).toBeVisible({ timeout: 30_000 });
  await expect(panel.getByText('Name your drive')).toBeHidden();

  await expand.click();
  await expect(panel.getByText('Name your drive')).toBeVisible();
});

journeyTest(
  'Folding the Getting started panel is remembered for the user on another device',
  async ({ page, browser }) => {
    test.slow();
    await devDrive(page);
    const secret = await getDevDriveSecret(page);
    // The panel shows on a drive of your own: make one.
    await sideBarDriveSwitcher(page).click();
    await page.getByTestId('menu-item-new-drive').click();
    await expect(page.getByTestId('current-drive-title')).toHaveText(
      'My drive',
      {
        timeout: 30_000,
      },
    );
    const driveSubject = await page.evaluate(() => window.store.getDrive()!);
    const panel = page.getByTestId('getting-started');
    await expect(panel).toBeVisible({ timeout: 60_000 });
    await panel
      .getByRole('button', { name: /Collapse Getting started/ })
      .click();
    await expect(panel.getByText('Name your drive')).toBeHidden();

    // The same agent on a second device: no local state, same drive.
    const other = await openNewSubjectWindow(browser, page.url(), secret);
    // Cold four-core restore can finish navigation before the drive loads.
    // Bound resource readiness separately from the normal button click.
    await expect(
      other.getByRole('heading', { name: 'My drive', exact: true, level: 1 }),
    ).toBeVisible({ timeout: 30_000 });
    await other.getByRole('button', { name: 'Set as current drive' }).click();
    await expect
      .poll(() => other.evaluate(() => window.store.getDrive()))
      .toBe(driveSubject);
    const otherPanel = other.getByTestId('getting-started');
    await expect(
      otherPanel.getByRole('button', { name: /Expand Getting started/ }),
    ).toBeVisible({ timeout: 60_000 });
    await expect(otherPanel.getByText('Name your drive')).toBeHidden();
    await other.context().close();
  },
);

test(
  'A guest sees what to do next and the Save dialog opens in place',
  signInJourney,
  async ({ workspacePage: page }) => {
    const panel = page.getByTestId('getting-started');
    await expect(panel).toBeVisible({ timeout: 60_000 });
    await page.keyboard.press('Escape');

    // Not linked to an account: the panel's last row offers the next step.
    // Its wording about where the work is stored is not pinned here: on this
    // node the drive is on the server (see the first test, `unhosted: false`),
    // so "Only saved on this device" would be untrue. That claim has its own
    // test below.
    const row = panel.getByTestId('guest-save-row');
    await expect(row).toContainText('Connect a device');

    // Clicking it opens the dialog and leaves the page where it is.
    const drive = page.url();
    await row.click();
    const dialog = currentDialog(page);
    await expect(
      dialog.getByRole('heading', { name: 'Connect a device' }),
    ).toBeVisible();
    // True for a guest whatever the drive's storage: only this browser holds
    // the identity's key.
    await expect(dialog).toContainText('Only this browser can open your work');
    await expect(page).toHaveURL(drive);
    await page.keyboard.press('Escape');
    await expect(dialog).toHaveCount(0);
    await expect(row).toBeVisible();
  },
);

/** True once the Get started drive is known to be on this server. */
async function driveIsOnTheServer(page: Page) {
  await expect
    .poll(
      () =>
        page.evaluate(() => {
          const drive = window.store.getDrive();

          return !!drive && !window.store.isUnhostedDrive(drive);
        }),
      { timeout: 30_000 },
    )
    .toBe(true);
  await waitForSynced(page);
}

// The guest row used to say the work is only saved on this device while the
// drive is on the server. The note now follows the sidebar's condition.
test('The guest Save row does not say the work is only on this device while the drive is on the server', async ({
  workspacePage: page,
}) => {
  const row = page.getByTestId('guest-save-row');
  await expect(row).toBeVisible({ timeout: 60_000 });
  await driveIsOnTheServer(page);
  await expect(row).not.toContainText('Only saved on this device');
});

test(
  'The sidebar says "Only on this device" exactly when the drive is not synced',
  signInJourney,
  async ({ workspacePage: page }) => {
    const sidebar = page.getByTestId('sidebar');
    await expect(
      sidebar.getByRole('button', { name: 'Start here' }).first(),
    ).toBeVisible({ timeout: 60_000 });
    await page.keyboard.press('Escape');
    const note = page.getByTestId('sidebar-unhosted');

    // On a node the Get started drive is synced: no note. Asserted only after
    // the sidebar has its children and the drive is known to be on the server,
    // or the absence would hold before the note could render at all.
    await driveIsOnTheServer(page);
    await expect(note).toHaveCount(0);

    // The same drive marked unhosted (what a node-less origin does, kept in
    // localStorage): after a reload the note is there, and it leads to the
    // sync settings for this drive.
    const drive = await page.evaluate(() => {
      const subject = window.store.getDrive()!;
      window.store.registerUnhostedDrive(subject);

      return subject;
    });
    await page.reload();
    await expect(note).toBeVisible({ timeout: 30_000 });
    await expect(note).toContainText('Only on this device');
    await note.click();
    await expect(page).toHaveURL(/section=sync/);
    expect(new URL(page.url()).searchParams.get('drive')).toBe(drive);

    // Promoted back to a synced drive: the note goes away again, also after a
    // reload.
    await expect
      .poll(() =>
        page.evaluate(() => window.store.getSyncStatus().serverConnected),
      )
      .toBe(true);
    await page.evaluate(d => window.store.promoteLocalDrive(d), drive);
    await page.reload();
    await expect(
      sidebar.getByRole('button', { name: 'Start here' }).first(),
    ).toBeVisible({ timeout: 30_000 });
    await driveIsOnTheServer(page);
    await expect(note).toHaveCount(0);
  },
);

test('The sidebar drive header is split: the name opens the drive, the chevron the switcher', async ({
  workspacePage: page,
}) => {
  await expect(page.getByTestId('getting-started')).toBeVisible({
    timeout: 60_000,
  });
  await page.keyboard.press('Escape');

  const sidebar = page.getByTestId('sidebar');
  const open = sidebar.getByRole('button', {
    name: 'Open Welcome to Atomic',
  });
  const switcher = sidebar.getByRole('button', { name: 'Switch Drive' });
  await expect(open).toBeVisible();
  await expect(switcher).toBeVisible();

  // The chevron opens the menu and leaves the page where it is.
  const here = page.url();
  await switcher.click();
  await expect(page.getByRole('menuitem', { name: 'New Drive' })).toBeVisible();
  await expect(page).toHaveURL(here);
  await page.keyboard.press('Escape');

  // The name goes to the drive's page, away from the document landed on.
  await open.click();
  await expect(page).not.toHaveURL(here);
  await expect(page.getByTestId('current-drive-title')).toHaveText(
    'Welcome to Atomic',
  );
  await sidebar.getByRole('button', { name: 'Start here' }).first().click();
  await expect(page).toHaveURL(here);
});

test('Creating a new drive leaves exactly one Getting started panel', async ({
  workspacePage: page,
}) => {
  const panels = page.getByTestId('getting-started');
  await expect(panels).toHaveCount(1, { timeout: 60_000 });
  await page.keyboard.press('Escape');

  await sideBarDriveSwitcher(page).click();
  await page.getByTestId('menu-item-new-drive').click();
  // Get started made the personal drive "My drive", so the new one is numbered.
  await expect(page.getByTestId('current-drive-title')).toHaveText(
    'My drive 2',
    { timeout: 30_000 },
  );
  // A one-time hint points at the switcher, and closes on its X.
  const hint = page.getByTestId('ui-hint-drive-switcher');
  await expect(hint).toBeVisible({ timeout: 30_000 });
  await expect(hint).toHaveText('Switch back to your previous drive here');
  await page
    .getByRole('dialog')
    .filter({ has: hint })
    .getByRole('button', { name: 'Close', exact: true })
    .click();
  await expect(hint).toHaveCount(0);

  await expect(panels).toHaveCount(1, { timeout: 30_000 });
  await expect(panels).toBeVisible();
  // Give a stale panel the time it would need to linger.
  await page.waitForTimeout(2000);
  await expect(panels).toHaveCount(1);
});

test('Name your drive renames the drive, not the document on screen', async ({
  workspacePage: page,
}) => {
  const panel = page.getByTestId('getting-started');
  await expect(panel).toBeVisible({ timeout: 60_000 });
  await page.keyboard.press('Escape');

  // Landed on the document, not the drive.
  await expect(editableTitle(page)).toHaveText('Start here', {
    timeout: 30_000,
  });

  // The step goes to the drive's page and points at its title.
  await panel.getByRole('button', { name: 'Name your drive' }).click();
  const hint = page.getByTestId('ui-hint-drive-title');
  await expect(hint).toBeVisible({ timeout: 15_000 });
  await expect(hint).toHaveText('Click to name your drive');
  await expect(editableTitle(page)).toHaveText('Welcome to Atomic');
  await editableTitle(page).click();
  await expect(hint).toHaveCount(0);
  await expect(editableTitle(page)).toHaveRole('textbox', {
    timeout: 15_000,
  });
  await page.keyboard.press(
    process.platform === 'darwin' ? 'Meta+a' : 'Control+a',
  );
  await page.keyboard.type('Garden Club');
  await page.keyboard.press('Enter');

  await expect(page.getByTestId('current-drive-title')).toHaveText(
    'Garden Club',
    { timeout: 30_000 },
  );
  await page.locator('[data-sidebar-id]', { hasText: 'Start here' }).click();
  await expect(editableTitle(page)).toHaveText('Start here', {
    timeout: 30_000,
  });
});

test('Make something points at the New row, and the X or Escape closes it', async ({
  workspacePage: page,
}, testInfo) => {
  const panel = page.getByTestId('getting-started');
  await expect(panel).toBeVisible({ timeout: 60_000 });
  await page.keyboard.press('Escape');

  const step = panel.getByRole('button', { name: 'Make something' });
  const hint = page.getByTestId('ui-hint-new-row');

  // Hovering shows the hint itself, and moving off hides it again.
  // The starter document is inserted above this step as the drive is seeded.
  // Hover the row once the sidebar has reached its final layout.
  const sidebar = page.getByTestId('sidebar');
  await expect(
    sidebar.getByRole('button', { name: 'Start here', exact: true }),
  ).toBeVisible();
  await expect(
    sidebar.getByRole('button', { name: 'New Document' }),
  ).toBeVisible();
  await waitForSynced(page);
  await step.hover();
  await expect(hint).toHaveText('Make a document or table here');

  if (testInfo.repeatEachIndex === 0) {
    await testInfo.attach('new-row-hover-hint', {
      body: await page.screenshot(),
      contentType: 'image/png',
    });
  }

  await page.mouse.move(600, 400);
  await expect(hint).toHaveCount(0);

  // A click keeps it, also once the pointer leaves.
  await step.click();
  await page.mouse.move(600, 400);
  await expect(hint).toHaveText('Make a document or table here');
  await page
    .getByRole('dialog')
    .filter({ has: hint })
    .getByRole('button', { name: 'Close', exact: true })
    .click();
  await expect(hint).toHaveCount(0);

  await step.click();
  await expect(hint).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(hint).toHaveCount(0);
});

mobileTest(
  'The Getting started list is on the drive page of a phone, with the sidebar closed',
  async ({ workspacePage: page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    // They land on the Start here document; the list is on the drive's page.
    await expect(editableTitle(page)).toHaveText('Start here', {
      timeout: 60_000,
    });
    const driveSubject = await page.evaluate(async () => {
      const subject = new URL(window.location.href).searchParams.get(
        'subject',
      )!;
      const doc = await window.store.getResource(subject);

      return doc.get('https://atomicdata.dev/properties/parent') as string;
    });
    await page.goto(
      `${FRONTEND_URL}/app/show?subject=${encodeURIComponent(driveSubject)}`,
    );
    const list = page.getByTestId('getting-started-page');
    await expect(list).toBeVisible({ timeout: 60_000 });
    await expect(list).toContainText('0 of 4');

    // Sidebar closed: the page's own list is the way in.
    // (it only peeks out as a thin edge).
    const sidebarRight = async () =>
      (await page.getByTestId('sidebar').boundingBox())!.x +
      (await page.getByTestId('sidebar').boundingBox())!.width;

    await expect.poll(sidebarRight).toBeLessThan(24);

    // A step about the page shows its hint right there.
    await list.getByRole('button', { name: 'Name your drive' }).click();
    await expect(page.getByTestId('ui-hint-drive-title')).toHaveText(
      'Click to name your drive',
    );
    await page.keyboard.press('Escape');

    // A step about the sidebar opens it first, then shows the hint.
    await list.getByRole('button', { name: 'Make something' }).click();
    await expect(page.getByTestId('ui-hint-new-row')).toHaveText(
      'Make a document or table here',
    );
    await expect.poll(sidebarRight).toBeGreaterThan(150);
  },
);

test('Copying an invite link ticks the Invite step, with no account portal', async ({
  workspacePage: page,
  context,
}) => {
  await context.grantPermissions(['clipboard-read', 'clipboard-write']);
  const panel = page.getByTestId('getting-started');
  await expect(panel).toBeVisible({ timeout: 60_000 });
  await page.keyboard.press('Escape');
  await expect(panel).toContainText('0 of 4');
  // Share the drive, not the document landed on.
  await page
    .getByTestId('sidebar')
    .getByRole('button', { name: 'Open Welcome to Atomic' })
    .click();
  await expect(page.getByTestId('current-drive-title')).toHaveText(
    'Welcome to Atomic',
  );

  await page.getByRole('button', { name: 'Share', exact: true }).click();
  const dialog = currentDialog(page);
  // First share: the dialog asks who you are before it shows the invite UI.
  await dialog.getByLabel('Full name').fill('Test Person');
  await dialog.getByLabel('Full name').press('Enter');
  await dialog.getByRole('button', { name: 'Copy invite link' }).click();
  await expect(page.getByText('Invite link copied')).toBeVisible({
    timeout: 30_000,
  });

  // The link is listed as an invite, without an address, and the step ticks.
  const row = dialog.locator('[data-test="share-invited"]');
  await expect(row).toContainText('Invite link');
  await expect(row).toContainText('Copied');
  await page.keyboard.press('Escape');
  await expect(panel).toContainText('1 of 4', { timeout: 30_000 });

  // Derived from the record, so it survives a reload and shows in the list.
  await page.reload();
  await expect(panel).toContainText('1 of 4', { timeout: 30_000 });
  await page.getByRole('button', { name: 'Share', exact: true }).click();
  await expect(
    currentDialog(page).locator('[data-test="share-invited"]'),
  ).toContainText('Invite link', { timeout: 30_000 });
});

deniedClipboardTest(
  'A denied clipboard still records the invite link and ticks the step',
  async ({ workspacePage: page }) => {
    const panel = page.getByTestId('getting-started');
    await expect(panel).toBeVisible({ timeout: 60_000 });
    await page.keyboard.press('Escape');
    await expect(panel).toContainText('0 of 4');
    // Share the drive, not the document landed on.
    await page
      .getByTestId('sidebar')
      .getByRole('button', { name: 'Open Welcome to Atomic' })
      .click();
    await expect(page.getByTestId('current-drive-title')).toHaveText(
      'Welcome to Atomic',
    );

    await page.getByRole('button', { name: 'Share', exact: true }).click();
    const dialog = currentDialog(page);
    await dialog.getByLabel('Full name').fill('Test Person');
    await dialog.getByLabel('Full name').press('Enter');
    await dialog.getByRole('button', { name: 'Copy invite link' }).click();
    await expect(
      page.getByText('Could not copy the link. Select it and copy it by hand.'),
    ).toBeVisible({ timeout: 30_000 });

    const row = dialog.locator('[data-test="share-invited"]');
    await expect(row).toContainText('Invite link', { timeout: 30_000 });
    await page.keyboard.press('Escape');
    await expect(panel).toContainText('1 of 4', { timeout: 30_000 });
  },
);

/**
 * The portal's email link (`/app/welcome?from_portal=true`) in a browser that
 * already holds an identity used to start identity creation and replace it,
 * archiving the old agent. It keeps the identity and opens the app instead;
 * with an account service the reconcile gate then adopts it. Opened as a cold
 * load, so the identity comes from IndexedDB, as from a mail client.
 */
test(
  'a portal link does not replace the identity this browser holds',
  signInJourney,
  async ({ workspacePage: page }) => {
    await expect(page).not.toHaveURL(/\/app\/welcome/, { timeout: 60_000 });
    await expect(editableTitle(page)).toHaveText('Start here', {
      timeout: 30_000,
    });
    const held = await page.evaluate(() => window.store.getAgent()?.subject);
    expect(held).toBeTruthy();

    await page.goto(
      `${FRONTEND_URL}/app/welcome?from_portal=true&email=someone%40example.com`,
    );
    await expect(page).not.toHaveURL(/\/app\/welcome/, { timeout: 30_000 });
    await expect(page).not.toHaveURL(/from_portal/);
    await expect(
      page.getByRole('heading', { name: 'How your colleagues see you' }),
    ).toHaveCount(0);
    expect(await page.evaluate(() => window.store.getAgent()?.subject)).toBe(
      held,
    );
    await expect(editableTitle(page)).toBeVisible({ timeout: 30_000 });
  },
);
