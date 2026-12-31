import { core, preferencesSchema, taskSchema } from '@tomic/lib';
import { test as base, expect, type Locator, type Page } from './fixtures';
import {
  FRONTEND_URL,
  clickGetStartedWhenReady,
  currentDialog,
  editableTitle,
  signInJourney,
  sidebarResourceLink,
  waitForTableBuild,
} from './test-utils';

/**
 * Get started, all of it: every practice task is opened with one click in the
 * Start here document and then really done. For each task this asserts what that single
 * click opens, and that doing the thing ticks the task off by itself.
 *
 * What ticks a task on a plain node is covered in `get-started.spec.ts`. This
 * is a guest in the hosted app, the only place that also asks to register, so
 * it runs against an account service that lives in the test.
 */

interface AccountService {
  /** Addresses that asked for a sign-in link. */
  asked: string[];
  /** Open the mailed link: the next `/me` has a session. */
  approve: () => void;
  /** Signed in already, to an account that has this identity elsewhere. */
  signedInWith: (agent: string) => void;
}

const json = <T>(text: string | null) => JSON.parse(text ?? '{}') as T;

/** An account with Cloud Vault, on the app's own origin like the hosted one. */
async function accountService(page: Page): Promise<AccountService> {
  const origin = new URL(FRONTEND_URL).origin;
  const service = { asked: [] as string[], email: '', approved: false };
  let recovery: Record<string, unknown> | undefined;
  let agentLink: { agent_subject: string } | null = null;

  const vaults = new Map<
    string,
    {
      enrollment: Record<string, unknown>;
      key?: string;
      objects: number;
      lanes: Record<string, number>;
      checkpoints: Array<{ checkpoint_n: number }>;
    }
  >();

  await page.addInitScript(portalUrl => {
    Object.assign(window, { __ATOMIC_MANAGED__: { portalUrl } });
    // An invite link to a drive without a server needs a place for the two
    // browsers to meet; `fixtures.ts` answers it with an empty room.
    localStorage.setItem(
      'peer-signaling-url',
      'wss://signalling.invalid/webrtc-signal',
    );
  }, origin);

  await page.route(
    url => url.origin === origin && url.pathname.startsWith('/api/'),
    async route => {
      const request = route.request();
      const path = new URL(request.url()).pathname.slice('/api'.length);
      const method = request.method();
      const answer = (body?: unknown) =>
        body === undefined
          ? route.fulfill({ status: 204 })
          : route.fulfill({ json: body });

      if (path === '/auth/providers')
        return answer({ google: false, apple: false, github: false });

      if (path === '/signup') {
        service.email = json<{ email: string }>(request.postData()).email;
        service.asked.push(service.email);

        return answer({ status: 'sent' });
      }

      if (!service.approved) return answer();
      if (path === '/me')
        return answer({ email: service.email, fresh_sign_in: true });

      if (path === '/recovery-secret') {
        if (method === 'PUT')
          recovery = {
            wrappers: [],
            ...json<object>(request.postData()),
            owner_email: service.email,
          };

        return answer(recovery);
      }

      if (path === '/agent-link/challenge') {
        const { agent_subject } = json<{ agent_subject: string }>(
          request.postData(),
        );
        agentLink = { agent_subject };

        return answer({ agent_subject, nonce: 'nonce', challenge: 'link' });
      }

      if (path === '/agent-link') return answer(agentLink);
      if (path === '/drives/catalog')
        return answer({ drives: [], removed: [] });
      if (path === '/cloud-vault/eligibility')
        return answer({ can_enroll: true });
      if (path === '/cloud-vault/drives')
        return answer([...vaults.values()].map(v => v.enrollment));

      if (path === '/cloud-vault/enroll') {
        const { drive_subject, agent_subject } = json<{
          drive_subject: string;
          agent_subject: string;
        }>(request.postData());
        const known = [...vaults.values()].find(
          v => v.enrollment.drive_subject === drive_subject,
        );
        const pseudonym = `vault${vaults.size}`;
        const vault = known ?? {
          enrollment: {
            id: pseudonym,
            drive_subject,
            agent_subject,
            drive_pseudonym: pseudonym,
            status: 'active',
            used_bytes: 0,
            quota_bytes: 1e9,
            last_backup_at: null,
            key_epoch: 1,
          },
          objects: 0,
          lanes: {},
          checkpoints: [],
        };
        if (!known) vaults.set(pseudonym, vault);

        return answer({ enrollment: vault.enrollment });
      }

      const [, pseudonym, action] =
        path.match(/^\/cloud-vault\/([^/]+)\/([^/]+)/) ?? [];
      const vault = vaults.get(pseudonym);
      if (!vault) return answer([]);

      switch (action) {
        case 'key':
          if (method === 'PUT') {
            vault.key = json<{ envelope: string }>(request.postData()).envelope;

            return answer({});
          }

          return answer(
            vault.key ? { envelope: vault.key, key_epoch: 1 } : undefined,
          );
        case 'state':
          return answer({
            enrollment: vault.enrollment,
            lanes: vault.lanes,
            checkpoints: vault.checkpoints,
            pending_uploads: 0,
            confirmed_objects: vault.objects,
          });

        case 'upload-urls': {
          const { objects } = json<{
            objects: Array<{
              kind: string;
              size_bytes: number;
              checkpoint_n?: number;
              lane_device_pubkey?: string;
              segment?: number;
              content_hash?: string;
              chunk_index?: number;
            }>;
          }>(request.postData());
          const pad = (n = 0) => String(n).padStart(6, '0');

          return answer({
            uploads: objects.map(object => {
              if (object.kind === 'pack')
                vault.lanes[object.lane_device_pubkey!] = object.segment!;
              const key = {
                checkpoint: `checkpoints/ckpt-${pad(object.checkpoint_n)}.loro`,
                pack: `lanes/${object.lane_device_pubkey}/seg-${pad(object.segment)}.pack`,
                blob: `blobs/${object.content_hash}/${pad(object.chunk_index)}`,
              }[object.kind];

              return {
                object_id: `${pseudonym}/${key}`,
                object_key: `vault/${pseudonym}/${key}`,
                url: `${origin}/api/cloud-vault/${pseudonym}/put`,
                method: 'PUT',
                headers: [],
                size_bytes: object.size_bytes,
              };
            }),
          });
        }

        case 'confirm-upload':
          vault.objects++;

          return answer({});
        case 'checkpoint':
          vault.checkpoints.push(json(request.postData()));

          return answer({});
        case 'put':
          return answer({});
        default:
          return answer([]);
      }
    },
  );

  return {
    asked: service.asked,
    approve: () => {
      service.approved = true;
    },
    signedInWith: agent_subject => {
      service.email = 'robin@example.com';
      service.approved = true;
      agentLink = { agent_subject };
    },
  };
}

/** A guest who just pressed Get started, in the hosted app. */
const test = base.extend<{ account: AccountService; guest: Page }>({
  account: async ({ page }, use) => {
    await use(await accountService(page));
  },
  guest: [
    async ({ page, account: _ }, use) => {
      await page.goto(`${FRONTEND_URL}/app/welcome`);
      await clickGetStartedWhenReady(page);
      await expect(startHere(page)).toBeVisible({ timeout: 60_000 });
      await expect
        .poll(() => isDone(page, 'finish'), { timeout: 30_000 })
        .toBe(false);
      await use(page);
    },
    { timeout: 120_000 },
  ],
});

/** Whether the task is checked off, or undefined when there is no such task. */
async function isDone(page: Page, id: string) {
  return page.evaluate(
    async ({ rowId, completedAt, welcomeDrive }) => {
      const store = window.store;
      if (!store?.getAgent()?.subject) return;
      const home = await store.getResource(await store.privateDriveSubject());
      const drive = home.get(welcomeDrive);
      if (typeof drive !== 'string') return;
      const board = await store.findByLocalId(
        drive,
        drive,
        'atomic.welcome.tasks.v1',
      );
      const row =
        board && (await store.findByLocalId(drive, board.subject, rowId));

      return row ? typeof row.get(completedAt) === 'number' : undefined;
    },
    {
      rowId: `atomic.onboarding.v1:${id}`,
      completedAt: taskSchema.properties.completedAt,
      welcomeDrive: preferencesSchema.properties.welcomeDrive,
    },
  );
}

const ticksOff = (page: Page, id: string) =>
  expect.poll(() => isDone(page, id), { timeout: 30_000 }).toBe(true);

const parentOf = (page: Page) =>
  page.evaluate(
    async ({ parent }) => {
      const subject = new URL(location.href).searchParams.get('subject')!;

      return (await window.store.getResource(subject)).get(parent);
    },
    { parent: core.properties.parent },
  );

const startHere = (page: Page) => sidebarResourceLink(page, 'Start here');

/** The practice task's line in the document, and the words on it. */
const item = (page: Page, name: string) =>
  page.locator('#document-editor li[data-task]').filter({
    has: page.getByRole('button', { name: `Open ${name}`, exact: true }),
  });
const words = (page: Page, name: string) =>
  item(page, name).locator('.doc-task-words');

async function myTasks(page: Page): Promise<Locator> {
  await page.getByTestId('tasks-open-page').click();
  await expect(page).toHaveURL(/\/app\/my-tasks/);

  return page.getByRole('main');
}

/** The one click every task gets, on its words. */
async function openTask(page: Page, name: string) {
  await startHere(page).click();
  await expect(editableTitle(page)).toHaveText('Start here');
  await words(page, name).click();
}

const ORDER = [
  'Edit this document',
  'Set your name',
  'Name your drive',
  'Register with email',
  'Invite someone',
  'Make a table',
  'Make a form',
  'Send a message',
  'Talk to the AI',
  'Build an app with AI',
  'Connect an app',
  'Install the desktop app',
  'Track time on this task',
  'Check off this task',
];

test(
  'every practice task opens what it is about in one click, and ticks itself off when done',
  signInJourney,
  async ({ guest: page, account, context }) => {
    // Fourteen tasks for real, each a few seconds of ordinary app work.
    test.setTimeout(240_000);
    await context.grantPermissions(['clipboard-read', 'clipboard-write']);
    const landing = page.url();
    const welcome = await page.evaluate(() => window.store.getDrive());

    await test.step('the tasks are in a logical order, in the document and in My tasks', async () => {
      await expect(page.locator('#document-editor li[data-task] p')).toHaveText(
        ORDER,
      );
      const main = await myTasks(page);
      await expect(
        main.getByTestId('issue-row').getByRole('link', {
          name: new RegExp(`^(${ORDER.join('|')})$`),
        }),
      ).toHaveText(ORDER);
    });

    await test.step('Set your name: the name field, focused', async () => {
      await openTask(page, 'Set your name');
      const field = page.getByLabel('Your name', { exact: true });
      await expect(field).toBeFocused();
      await page.keyboard.type('Robin');
      await page.keyboard.press('Enter');
      await ticksOff(page, 'profile');
    });

    await test.step('Name your drive: its title, ready to type over', async () => {
      await openTask(page, 'Name your drive');
      await expect(editableTitle(page)).toHaveRole('textbox');
      await expect(editableTitle(page)).toBeFocused();
      await page.keyboard.type('Garden Club');
      await page.keyboard.press('Enter');
      await expect(page.getByTestId('current-drive-title')).toHaveText(
        'Garden Club',
      );
      await ticksOff(page, 'name');
    });

    await test.step('Edit this document: what to do, above the document', async () => {
      await openTask(page, 'Edit this document');
      // What was done elsewhere is checked off here, which is no edit.
      for (const name of ['Set your name', 'Name your drive'])
        await expect(item(page, name).getByRole('checkbox')).toBeChecked();
      expect(await isDone(page, 'edit')).toBe(false);
      await expect(page.getByTestId('task-bar')).toContainText(
        'Type a sentence',
      );
      expect(new URL(page.url()).searchParams.get('subject')).toBe(
        new URL(landing).searchParams.get('subject'),
      );
      await page.locator('#document-editor p').first().click();
      await page.keyboard.type('My first edit');
      await ticksOff(page, 'edit');
    });

    await test.step('Register with email: the register dialog, right here', async () => {
      await openTask(page, 'Register with email');
      await expect(editableTitle(page)).toHaveText('Start here');
      const dialog = currentDialog(page);
      await expect(
        dialog.getByRole('heading', { name: 'Register with email' }),
      ).toBeVisible();
      await dialog.getByLabel('Email').fill('robin@example.com');
      await dialog.getByRole('button', { name: 'Email me a link' }).click();
      await expect(dialog).toContainText('robin@example.com');
      expect(account.asked).toEqual(['robin@example.com']);
      expect(await isDone(page, 'save')).toBe(false);
      account.approve();
      await expect(dialog).toBeHidden({ timeout: 30_000 });
      // Not the sign-in alone: the drive has a backup now.
      await ticksOff(page, 'save');
    });

    await test.step('Invite someone: the Share dialog of the drive', async () => {
      await openTask(page, 'Invite someone');
      const dialog = currentDialog(page);
      await expect(
        dialog.getByRole('heading', { name: 'Share Garden Club' }),
      ).toBeVisible();
      await dialog.getByRole('button', { name: 'Copy invite link' }).click();
      await expect(dialog.locator('[data-test="share-invited"]')).toContainText(
        'Invite link',
        { timeout: 30_000 },
      );
      await page.keyboard.press('Escape');
      await expect(dialog).toBeHidden();
      await ticksOff(page, 'invite');
    });

    await test.step('Make a form: a form to edit, in the drive', async () => {
      await openTask(page, 'Make a form');
      await expect(page.getByTitle('Add field')).toBeVisible({
        timeout: 30_000,
      });
      expect(await parentOf(page)).toBe(welcome);
      await ticksOff(page, 'form');
      // The form's own table of responses is not a table someone made.
      expect(await isDone(page, 'table')).toBe(false);
    });

    await test.step('Make a table: the New Table dialog', async () => {
      await openTask(page, 'Make a table');
      const dialog = currentDialog(page);
      await dialog.getByPlaceholder('New Table').fill('Plants');
      await dialog.getByRole('button', { name: 'Create', exact: true }).click();
      await waitForTableBuild(page);
      await expect(editableTitle(page)).toHaveText('Plants');
      expect(await parentOf(page)).toBe(welcome);
      await ticksOff(page, 'table');
    });

    // The next five need a second person, a model, an app catalog or another
    // device to finish, so only the click is checked.
    await test.step('Send a message: a new message', async () => {
      await openTask(page, 'Send a message');
      const dialog = currentDialog(page);
      await expect(
        dialog.getByRole('heading', { name: 'New message' }),
      ).toBeVisible();
      await expect(dialog.getByPlaceholder('Name or Atomic ID')).toBeVisible();
      // Nobody has joined yet, so the way on is to invite someone.
      await expect(dialog).toContainText('Nobody else is in this drive yet.');
      await dialog.getByRole('button', { name: 'Invite someone' }).click();
      await expect(
        currentDialog(page).getByRole('heading', { name: /^Share / }),
      ).toBeVisible();
      await page.keyboard.press('Escape');
      await expect(dialog).toBeHidden();
    });

    for (const name of ['Talk to the AI', 'Build an app with AI']) {
      await test.step(`${name}: the AI panel, beside the document`, async () => {
        await openTask(page, name);
        const panel = page.getByTestId('ai-sidebar');
        await expect(panel).toHaveAttribute('data-open');
        await expect(editableTitle(page)).toHaveText('Start here');
        await panel.getByRole('button', { name: 'Close AI Sidebar' }).click();
        await expect(panel).not.toHaveAttribute('data-open');
      });
    }

    await test.step('Connect an app: the Apps page, every app in view', async () => {
      await openTask(page, 'Connect an app');
      await expect(page).toHaveURL(/\/app\/apps\?experimental=true/);
      await expect(
        page.getByRole('checkbox', { name: 'Show experimental apps' }),
      ).toBeChecked();
    });

    await test.step('Install the desktop app: the download', async () => {
      await openTask(page, 'Install the desktop app');
      await expect(
        page
          .getByTestId('task-bar')
          .getByRole('button', { name: 'Get the desktop app' }),
      ).toBeVisible();
    });

    await test.step('Track time on this task: a timer to start and pause', async () => {
      await openTask(page, 'Track time on this task');
      const bar = page.getByTestId('task-bar');
      await expect(bar).toContainText('Press Play on this task');
      await bar.getByRole('button', { name: 'Start task timer' }).click();
      await bar.getByRole('button', { name: 'Pause task timer' }).click();
      await ticksOff(page, 'timer');
    });

    await test.step('Check off this task: a checkbox', async () => {
      await openTask(page, 'Check off this task');
      await expect(page.getByTestId('task-bar')).toContainText(
        'Click the circle',
      );
      await item(page, 'Check off this task').getByRole('checkbox').click();
      await ticksOff(page, 'finish');
      await expect(
        (await myTasks(page)).getByRole('link', {
          name: 'Check off this task',
        }),
      ).toHaveCount(0);
    });
  },
);

test(
  'Get started opens the account someone is signed in to, not a new identity next to it',
  signInJourney,
  async ({ page, account }) => {
    account.signedInWith(
      'atomic:agent:aGFzIGFuIGlkZW50aXR5IGVsc2V3aGVyZSwgeWVzLi4',
    );
    await page.goto(`${FRONTEND_URL}/app/welcome`);
    await clickGetStartedWhenReady(page);
    await expect(
      page.getByRole('heading', { name: 'Continue where you started' }),
    ).toBeVisible({ timeout: 30_000 });
    await expect(page.getByText('robin@example.com')).toBeVisible();
    expect(
      await page.evaluate(() => window.store.getAgent()?.subject),
    ).toBeUndefined();
  },
);

test.describe('on a phone', () => {
  test.use({ viewport: { width: 390, height: 844 }, hasTouch: true });

  test(
    'it starts on Start here without the menu, and a tap there opens a task without the keyboard',
    signInJourney,
    async ({ guest: page }) => {
      const sidebar = page.getByTestId('sidebar');
      await expect(editableTitle(page)).toHaveText('Start here');
      await expect(page.locator('#document-editor')).toBeVisible();
      await expect(startHere(page)).not.toBeInViewport();

      // The menu is one tap away, and has no warnings for a newcomer.
      await page.getByRole('button', { name: /Show \/ hide sidebar/ }).tap();
      await expect(startHere(page)).toBeInViewport();
      await expect(page.getByTestId('sidebar-unhosted')).toHaveCount(0);
      // My tasks is there, folded: the document has the same tasks.
      await expect(sidebar.getByTestId('tasks-open-page')).toBeVisible();
      await expect(
        sidebar.getByRole('link', { name: 'Set your name' }),
      ).toHaveCount(0);

      await startHere(page).tap();
      await expect(startHere(page)).not.toBeInViewport();
      const timer = 'Track time on this task';
      await words(page, timer).tap();
      const bar = page.getByTestId('task-bar');
      await expect(
        bar.getByRole('button', { name: 'Start task timer' }),
      ).toBeInViewport();
      await expect(page.locator('#document-editor')).not.toBeFocused();

      // Beside the words it is an ordinary line of text.
      const form = words(page, 'Make a form');
      await form.scrollIntoViewIfNeeded();
      const box = (await form.boundingBox())!;
      await page.touchscreen.tap(330, box.y + box.height / 2);
      await expect(page.locator('#document-editor')).toBeFocused();
      await page.keyboard.type(' today');
      await expect(page.locator('#document-editor')).toContainText(
        'Make a form today',
      );
      await expect(currentDialog(page)).toHaveCount(0);

      await item(page, 'Set your name')
        .getByRole('button', { name: 'Open Set your name' })
        .tap();
      await expect(page.getByLabel('Your name', { exact: true })).toBeFocused();
    },
  );

  test(
    'Register and Invite open over the page, with the drawer out of the way',
    signInJourney,
    async ({ guest: page, account }) => {
      const sidebar = page.getByTestId('sidebar');

      const openFromDrawer = async (name: string) => {
        await page.getByRole('button', { name: /Show \/ hide sidebar/ }).tap();
        await sidebar.getByTestId('tasks-open-page').tap();
        await expect(page).toHaveURL(/\/app\/my-tasks/);
        await page
          .getByRole('main')
          .getByRole('link', { name, exact: true })
          .tap();
      };

      await openFromDrawer('Register with email');
      const dialog = currentDialog(page);
      await expect(dialog.getByLabel('Email')).toBeInViewport();
      await expect(
        sidebar.getByTestId('sidebar-new-resource'),
      ).not.toBeInViewport();
      await dialog.getByLabel('Email').fill('robin@example.com');
      await dialog.getByRole('button', { name: 'Email me a link' }).tap();
      await expect(dialog).toContainText('robin@example.com');
      account.approve();
      await expect(dialog).toBeHidden({ timeout: 30_000 });
      await ticksOff(page, 'save');

      await openFromDrawer('Invite someone');
      await expect(
        currentDialog(page).getByRole('heading', { name: /^Share / }),
      ).toBeInViewport();
      await expect(
        sidebar.getByTestId('sidebar-new-resource'),
      ).not.toBeInViewport();
    },
  );
});
