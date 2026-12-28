import { ai, core } from '@tomic/lib';
import { expect, test } from './fixtures';
import {
  before,
  editableTitle,
  editTitle,
  FRONTEND_URL,
  getCurrentSubject,
  newResource,
  proxyEmbeddedNode,
  setTitle,
  typeInSearch,
  waitForSynced,
} from './test-utils';

test('the floating launcher searches in the main window without loading a second store', async ({
  page,
  context,
}) => {
  await before({ page });
  // Save a chat without opening it or sending a prompt. It can also be found
  // by the drive index, and should only appear once below the title prefix.
  await page.evaluate(
    async ({ isA, name }) => {
      const store = window.store;

      for (const title of ['Ask about Budget', 'Test 1, 2, 3...']) {
        const chat = await store.newResource({
          parent: await store.privateDriveSubject(),
          isA,
          propVals: { [name]: title },
        });
        await chat.save();
      }
    },
    { isA: ai.classes.aiChat, name: core.properties.name },
  );
  await newResource('document', page);
  await editTitle('Budget meeting', page);
  const editor = page.getByLabel('Rich Text Editor');
  await editor.locator('p').first().click();
  const notes =
    'Compare the estimates for the new office and agree on a budget before Friday.';
  await page.keyboard.insertText(notes);
  await expect(editor).toContainText(notes);
  await editor.blur();
  await waitForSynced(page);
  const documentUrl = page.url();
  const doc = await getCurrentSubject(page);
  await newResource('folder', page);
  const dateTitle = 'ontola/usertest-findings · 2026-10-31';
  await setTitle(page, dateTitle);
  const dated = await getCurrentSubject(page);
  await waitForSynced(page);
  await newResource('folder', page);
  await setTitle(page, 'Planning');
  const folder = await getCurrentSubject(page);
  await waitForSynced(page);

  // Two real pages. Only the native event relay between them is simulated.
  // Both now count as the desktop app, which reads its embedded node.
  await proxyEmbeddedNode(context);
  await context.addInitScript(() => {
    const channel = new BroadcastChannel('launcher-test');
    const handlers = new Map<string, (event: { payload: unknown }) => void>();
    channel.onmessage = ({ data }) =>
      handlers.get(data.name)?.({ payload: data.payload });
    const emit = (name: string, payload: unknown) =>
      channel.postMessage({ name, payload });
    Object.assign(window, {
      __TAURI_EVENT_PLUGIN_INTERNALS__: { unregisterListener() {} },
      __TAURI_INTERNALS__: {
        transformCallback: (handler: unknown) => handler,
        async invoke(
          command: string,
          args: {
            event: string;
            handler: (event: { payload: unknown }) => void;
            request: unknown;
            results: unknown;
            path: string;
          },
        ) {
          if (command === 'plugin:event|listen') {
            handlers.set(args.event, args.handler);
          } else if (command === 'launcher_request') {
            emit('atomic-launcher-request', args.request);
          } else if (command === 'launcher_results') {
            emit('atomic-launcher-results', args.results);
          } else if (command === 'launcher_open') {
            window.dispatchEvent(
              new CustomEvent('atomic-launcher-open', { detail: args.path }),
            );
          } else if (command === 'launcher_hide') {
            emit('atomic-launcher-hidden', null);
          }
        },
      },
    });
  });
  // Use a second known parent in drive history so the desktop palettes
  // must include both scopes in the same index lookup.
  await page.evaluate(parent => {
    localStorage.setItem(
      'driveHistory:' + window.store.getAgent()!.subject,
      JSON.stringify([parent]),
    );
  }, folder);
  await page.reload();
  await expect(page.getByRole('main')).toContainText('Planning');
  await expect(page).not.toHaveURL(documentUrl);
  const panel = await context.newPage();
  await panel.setViewportSize({ width: 680, height: 460 });
  const requests: string[] = [];
  panel.on('request', request => requests.push(request.url()));
  await panel.goto(FRONTEND_URL + '/launcher.html');
  const input = panel.getByRole('combobox');
  const preview = panel.getByRole('complementary');
  await expect(input).toBeFocused();
  await expect(panel.getByRole('option').first()).toContainText('Planning');
  await expect(preview).toContainText('Planning');
  await input.press('ArrowDown');
  await input.press('ArrowDown');
  await expect(preview).toContainText(notes);
  await panel.getByRole('option').first().hover();
  await expect(preview).toContainText('Planning');
  await expect(preview).not.toContainText(notes);
  // A chat matches synchronously. The current drive then supplies the
  // local index and the combined local + hosted result in quick succession.
  const history = await panel.evaluateHandle(() => {
    const changes: string[][] = [];
    new MutationObserver(() => {
      const titles = Array.from(
        document.querySelectorAll('[role=option] .title'),
        el => el.textContent || '',
      );
      changes.push(titles);
    }).observe(document.getElementById('results')!, { childList: true });

    return changes;
  });
  await page.evaluate(
    ({ local, hosted, datedSubject }) => {
      const store = window.store;
      const search = store.search.bind(store);

      store.search = async (q, opts) => {
        // The index found only a date. A locally held conversation has
        // the complete sequence in its title and must still come first.
        if (q === '1,2,3') return [datedSubject];
        if (q !== 'a') return search(q, opts);
        await new Promise(resolve => setTimeout(resolve, 12));
        opts?.onPartial?.([local]);
        await new Promise(resolve => setTimeout(resolve, 18));

        return [local, hosted];
      };
    },
    { local: doc, hosted: folder, datedSubject: dated },
  );
  await input.fill('a');
  await expect(panel.locator('#results')).not.toHaveAttribute(
    'aria-busy',
    'true',
  );
  await expect(
    panel.getByRole('option').filter({ hasText: 'Budget meeting' }),
  ).toBeVisible();
  await expect(
    panel.getByRole('option').filter({ hasText: 'Planning' }),
  ).toBeVisible();
  expect(await history.jsonValue()).toEqual([
    ['Ask about Budget', 'Planning', 'Budget meeting'],
  ]);
  await input.fill('1,2,3');
  await expect(panel.getByRole('option')).toContainText([
    'Test 1, 2, 3...',
    dateTitle,
  ]);
  await expect(preview).toContainText('Test 1, 2, 3...');
  await input.fill('new meeting');
  await expect(
    panel.getByTestId('palette-action-app-new-meeting'),
  ).toBeVisible();
  await expect(preview).toBeHidden();
  const taskTitle = 'Review José’s Q4 plan & milestones';
  const fallback = panel.getByRole('option', { name: /New task "/ });
  await expect(fallback).toHaveCount(0);
  await input.press('Escape');
  await panel.evaluate(() =>
    window.dispatchEvent(new CustomEvent('atomic-launcher-show')),
  );
  await expect(input).toHaveValue('');
  await expect(input).toBeFocused();
  const scopes: string[][] = [];
  page.on('request', request => {
    const url = new URL(request.url());
    if (url.pathname === '/search' && url.searchParams.get('q') === 'Budget')
      scopes.push((url.searchParams.get('parents') ?? '').split(','));
  });
  await input.fill('Budget');
  await expect(panel.locator('#results')).not.toHaveAttribute(
    'aria-busy',
    'true',
  );
  const results = panel.getByRole('option').and(panel.locator('.result'));
  await expect(results).toHaveCount(2);
  await expect(fallback).toHaveCount(0);
  await expect(results).toContainText(['Budget meeting', 'Ask about Budget']);
  expect(scopes).toEqual([expect.arrayContaining([folder])]);
  expect(scopes[0].length).toBeGreaterThan(1);
  await expect(
    panel.getByRole('option').filter({ hasText: 'Ask about Budget' }),
  ).toHaveCount(1);
  await expect(preview).toContainText(notes);
  await expect(input).toBeFocused();
  await expect(preview.getByText('Document', { exact: true })).toBeVisible();
  await expect(preview.locator('mark')).toHaveText('budget');
  await input.press('ArrowDown');
  await expect(preview).toContainText('Ask about Budget');
  await expect(preview).toContainText('AI chat');
  await input.press('ArrowUp');
  await expect(preview).toContainText(notes);
  expect(await panel.evaluate(() => 'store' in window)).toBe(false);
  expect(
    requests.filter(url =>
      /\.wasm|\/src\/App\.tsx|\/search\?|\/query\?/.test(url),
    ),
  ).toEqual([]);
  await input.press('Enter');
  await expect(page).toHaveURL(documentUrl);
  await panel.evaluate(() =>
    window.dispatchEvent(new CustomEvent('atomic-launcher-show')),
  );
  await input.fill(`  ${taskTitle}  `);
  await expect(fallback).toContainText(`New task "${taskTitle}"`);
  await expect(panel.getByRole('option').first()).toContainText(
    'Start AI Chat',
  );
  await input.press('ArrowDown');
  await expect(fallback).toHaveAttribute('aria-selected', 'true');
  await input.press('Enter');
  await expect(editableTitle(page)).toHaveText(taskTitle);
  await waitForSynced(page);
  await typeInSearch(page, 'Budget');
  const overlay = page.getByTestId('overlay-panel');
  const matches = overlay
    .locator('[data-index]')
    .filter({ hasText: /budget/i });
  await expect(matches).toHaveCount(2);
  await expect(matches).toContainText(['Budget meeting', 'Ask about Budget']);
  expect(scopes).toHaveLength(2);
  expect(scopes[1]).toEqual(scopes[0]);

  // Hold a new query open. Its predecessor stays painted, but pressing
  // Enter must never open the outdated result.
  const release = await page.evaluateHandle(() => {
    const store = window.store;
    const search = store.search.bind(store);
    let resume!: () => void;
    const gate = new Promise<void>(resolve => {
      resume = resolve;
    });

    store.search = async (q, opts) => {
      if (q === 'Planning') await gate;

      return search(q, opts);
    };

    // A title this page already knows is shown after 48 ms, answer or not
    // (`useWaitingForHits`). A busy machine takes longer than that to press
    // Enter, so hold that timer too.
    const setTimer = window.setTimeout.bind(window);
    window.setTimeout = ((run: () => void, delay?: number, ...args: []) =>
      setTimer(
        delay === 48 ? () => void gate.then(run) : run,
        delay,
        ...args,
      )) as typeof window.setTimeout;

    return () => {
      window.setTimeout = setTimer as typeof window.setTimeout;
      resume();
    };
  });
  const field = overlay.locator('input').first();
  await field.fill('Planning');
  const pending = overlay.locator('[aria-busy=true][inert]');
  await expect(pending).toContainText('Budget meeting');
  await field.press('Enter');
  await expect(pending).toBeVisible();
  await release.evaluate(resume => resume());
  await expect(overlay.locator('[data-index]').first()).toContainText(
    'Planning',
  );
  await field.fill('1,2,3');
  await expect(overlay.locator('[data-index]')).toContainText([
    'Test 1, 2, 3...',
    dateTitle,
  ]);

  await page.goto(FRONTEND_URL + '/app/search?query=Budget');
  const search = page.getByRole('main');
  await expect(search).toContainText('2 Results for Budget');
  await expect(search).toHaveText(/Budget meeting[\s\S]*Ask about Budget/);
});
