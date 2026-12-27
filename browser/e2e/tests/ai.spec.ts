import { isAtomicIdentifier } from '@tomic/lib';
import type { Page } from '@playwright/test';
import { test, expect } from './fixtures';
import {
  before,
  currentDriveTitle,
  editTitle,
  getCurrentSubject,
  newResource,
  openSubject,
  waitForSynced,
  reloadReconnected,
} from './test-utils';
import {
  AFTER_COMPACT_USER,
  AFTER_UNCOMPACT_USER,
  enableAIForTesting,
  FIRST_RESPONSE,
  FIRST_USER,
  sendChatMessage,
  setupAICompactMocks,
  setupAIRouteMocks,
  setupAIToolCallMocks,
  setupScriptedToolCallMocks,
} from './ai-mock';
import { expectCodeFrame } from './ollama-mock';

const MOCK_RESPONSE = 'This is a mock AI response.';

test.describe('AI Chat', () => {
  test.beforeEach(async ({ page }) => {
    // Route mocks and init scripts must be registered before page.goto()
    await setupAIRouteMocks(page, { chatResponse: MOCK_RESPONSE });
    await enableAIForTesting(page);
    await before({ page });
  });

  test('sends a message and displays AI response', async ({ page }) => {
    await sendChatMessage(page, 'Hello AI');
    await expect(page.getByText(MOCK_RESPONSE)).toBeVisible({
      timeout: 15_000,
    });
  });

  test('saves the chat and shows it in the AI Chats panel', async ({
    page,
  }) => {
    await sendChatMessage(page, 'Hello AI');
    await expect(page.getByText(MOCK_RESPONSE)).toBeVisible({
      timeout: 15_000,
    });

    // AIPanel polls the search index after ResourceSaved until the new chat
    // shows up (see AIPanel.tsx's pollUntilIndexed), rather than waiting out
    // a fixed delay.
    await expect(
      page.getByTestId('sidebar').getByRole('link', { name: 'Test Chat' }),
    ).toBeVisible({ timeout: 15_000 });
  });

  test('persists a partial assistant reply before the stream finishes and restores it after refresh', async ({
    page,
    browserName,
    browserDiagnostics,
  }) => {
    const partial =
      'Your bakery website will use the existing products table. Prices stay in Atomic.';
    await page.evaluate(text => {
      const originalFetch = window.fetch.bind(window);

      window.fetch = async (input, init) => {
        if (
          String(input).includes('/chat/completions') &&
          JSON.parse(String(init?.body ?? '{}')).stream
        ) {
          const chunk = {
            id: 'checkpoint-test',
            object: 'chat.completion.chunk',
            model: 'test',
            choices: [
              {
                index: 0,
                delta: {
                  role: 'assistant',
                  content: text.replace(' Prices stay in Atomic.', ''),
                },
                finish_reason: null,
              },
            ],
          };

          return new Response(
            new ReadableStream({
              start(controller) {
                controller.enqueue(
                  new TextEncoder().encode(
                    `data: ${JSON.stringify(chunk)}\n\n`,
                  ),
                );
                setTimeout(() => {
                  chunk.choices[0].delta.content = ' Prices stay in Atomic.';
                  controller.enqueue(
                    new TextEncoder().encode(
                      `data: ${JSON.stringify(chunk)}\n\n`,
                    ),
                  );
                }, 2000);
                // Deliberately keep the response open: onFinish must never run.
              },
            }),
            { headers: { 'Content-Type': 'text/event-stream' } },
          );
        }

        return originalFetch(input, init);
      };
    }, partial);
    await sendChatMessage(page, 'Make my bakery a website');
    await expect(page.getByText(partial)).toBeVisible({ timeout: 15000 });
    const chatLink = page
      .getByTestId('sidebar')
      .getByRole('link', { name: 'Test Chat' });
    await expect(chatLink).toBeVisible({ timeout: 15000 });
    const href = await chatLink.getAttribute('href');
    const subject = isAtomicIdentifier(href!)
      ? href!
      : new URL(href!, page.url()).searchParams.get('subject')!;
    const chatUrl = new URL(
      '/app/show?subject=' + encodeURIComponent(subject),
      page.url(),
    ).href;
    // Messages are entries of the chat log pages under the chat.
    await expect
      .poll(
        async () =>
          page.evaluate(
            async ({ subject: subjectArg, partial: partialArg }) => {
              const store = window.store;
              const chat = await store.getResource(subjectArg);
              const children = await chat.getChildrenCollection();
              await children.waitForReady();
              let entries = 0;
              let found = false;

              for (let i = 0; i < children.totalMembers; i++) {
                const member = await children.getMemberWithIndex(i);
                const child = member
                  ? await store.getResource(member)
                  : undefined;

                if (
                  !child?.hasClasses('https://atomicdata.dev/classes/ChatLog')
                )
                  continue;

                for (const { entry } of child.listChatLogEntries()) {
                  entries++;
                  if (String(entry.parts).includes(partialArg)) found = true;
                }
              }

              return entries === 2 && found;
            },
            { subject, partial },
          ),
        { timeout: 15000 },
      )
      .toBe(true);
    await waitForSynced(page);
    await expect
      .poll(
        async () =>
          page.evaluate(
            async ({ subject: subjectArg, partial: partialArg }) => {
              const store = window.store;

              const read = async (id: string) => {
                // `client` is private. Reached the same way this block reaches
                // `_pendingGenesis` below, and on purpose: the point of the
                // poll is what the SERVER holds, not what this tab believes.
                const result = await store['client'].fetchResourceHTTP(id, {
                  signInfo: {
                    agent: store.getAgent()!,
                    serverURL: store.getServerUrl(),
                  },
                  serverURL: store.getServerUrl(),
                });

                if (result.resource.error) {
                  const local = await store.getResource(id);

                  throw new Error(
                    JSON.stringify({
                      missing: id,
                      classes: local.getClasses(),
                      saveState: store.getSaveState(local),
                      isNew: local.new,
                      pendingGenesis: !!local['_pendingGenesis'],
                      parent: local.get(
                        'https://atomicdata.dev/properties/parent',
                      ),
                    }),
                  );
                }

                return result.resource;
              };

              const chat = await store.getResource(subjectArg);
              const children = await chat.getChildrenCollection();
              await children.waitForReady();
              let entries = 0;
              let found = false;

              for (let i = 0; i < children.totalMembers; i++) {
                const member = await children.getMemberWithIndex(i);

                if (!member) continue;

                const logPage = await read(member);

                if (
                  !logPage.hasClasses('https://atomicdata.dev/classes/ChatLog')
                )
                  continue;

                for (const { entry } of logPage.listChatLogEntries()) {
                  entries++;
                  if (String(entry.parts).includes(partialArg)) found = true;
                }
              }

              return entries === 2 && found;
            },
            { subject, partial },
          ),
        { timeout: 15000 },
      )
      .toBe(true);

    if (browserName === 'firefox') {
      browserDiagnostics.expect(
        'warning',
        /^\[WS\] close code=1001 reason="" wasClean=true opened=true$/,
        'Firefox closes the active WebSocket when this test deliberately navigates away from a streaming chat.',
        1,
      );
    }

    await page.goto(chatUrl);
    await reloadReconnected(page);
    await expect(page.getByText(partial, { exact: true }).first()).toBeVisible({
      timeout: 15000,
    });
  });

  test('keeps received reasoning when the provider rate-limits the response', async ({
    page,
    browserDiagnostics,
    browserName,
  }) => {
    if (browserName !== 'firefox')
      browserDiagnostics.expect(
        'error',
        /429.*Rate limit test/,
        'The mock deliberately emits a provider rate-limit error.',
        1,
      );
    browserDiagnostics.expect(
      'error',
      /^AI request failed:/,
      'The interrupted request is reported to the user.',
      1,
    );
    const loggedProviderErrors: unknown[] = [];

    if (browserName === 'firefox') {
      browserDiagnostics.expect(
        'error',
        /^JSHandle@object$/,
        'Firefox also logs the mock 429 as an object; its code and message are asserted below.',
        1,
      );
      page.on('console', async msg => {
        if (msg.text() === 'JSHandle@object') {
          for (const arg of msg.args())
            loggedProviderErrors.push(
              await arg.evaluate(value => ({
                code: value?.code,
                message: value?.message,
              })),
            );
        }
      });
    }

    const reasoning =
      'I will reuse the existing product prices for the bakery website.';
    await page.evaluate(text => {
      const originalFetch = window.fetch.bind(window);

      window.fetch = async (input, init) => {
        if (
          String(input).includes('/chat/completions') &&
          JSON.parse(String(init?.body ?? '{}')).stream
        ) {
          return new Response(
            new ReadableStream({
              start(controller) {
                const chunk = {
                  id: 'rate-limit-test',
                  object: 'chat.completion.chunk',
                  model: 'test',
                  choices: [
                    {
                      index: 0,
                      delta: { role: 'assistant', reasoning: text },
                      finish_reason: null,
                    },
                  ],
                };
                controller.enqueue(
                  new TextEncoder().encode(
                    `data: ${JSON.stringify(chunk)}\n\n`,
                  ),
                );
                setTimeout(() => {
                  controller.enqueue(
                    new TextEncoder().encode(
                      `data: ${JSON.stringify({ error: { code: 429, message: 'Rate limit test' } })}\n\ndata: [DONE]\n\n`,
                    ),
                  );
                  controller.close();
                }, 1500);
              },
            }),
            { headers: { 'Content-Type': 'text/event-stream' } },
          );
        }

        return originalFetch(input, init);
      };
    }, reasoning);
    await sendChatMessage(page, 'Make my bakery a website');
    await expect(page.getByText(reasoning, { exact: true })).toBeVisible({
      timeout: 15000,
    });
    await expect(page.getByText(/No answer from OpenRouter/)).toBeVisible({
      timeout: 15000,
    });
    if (browserName === 'firefox')
      await expect
        .poll(() => loggedProviderErrors)
        .toEqual([{ code: 429, message: 'Rate limit test' }]);
    // Error handling must leave the already received reasoning available.
    await expect(page.getByText(reasoning, { exact: true })).toBeVisible();
    const chatLink = page
      .getByTestId('sidebar')
      .getByRole('link', { name: 'Test Chat' });
    await expect(chatLink).toBeVisible();
    const href = await chatLink.getAttribute('href');
    const subject = isAtomicIdentifier(href!)
      ? href!
      : new URL(href!, page.url()).searchParams.get('subject')!;
    await waitForSynced(page);
    if (browserName === 'firefox')
      browserDiagnostics.expect(
        'warning',
        /^\[WS\] close code=1001 reason="" wasClean=true opened=true$/,
        'Firefox closes the WebSocket when this test navigates away from the interrupted chat.',
        1,
      );
    await page.goto(
      new URL('/app/show?subject=' + encodeURIComponent(subject), page.url())
        .href,
    );
    await reloadReconnected(page);
    await expect(
      page.getByText(reasoning, { exact: true }).first(),
    ).toBeVisible();
    await expect(
      page.getByRole('alert').filter({ hasText: 'Rate limit test' }).first(),
    ).toBeVisible();
  });

  test('new chat button clears the conversation', async ({ page }) => {
    await sendChatMessage(page, 'Hello AI');
    await expect(page.getByText(MOCK_RESPONSE)).toBeVisible({
      timeout: 15_000,
    });

    await page
      .getByTestId('ai-sidebar')
      .getByRole('button', { name: 'New Chat' })
      .click();
    await expect(page.getByText(MOCK_RESPONSE)).not.toBeVisible();
  });
});

test.describe('AI shell tool', () => {
  const TITLE = 'Making a folder for the plans';
  const SCRIPT = `id=$(create --class folder name="Shell Plans" | jq -r '.["@id"]')
set "$id" description="Made by a script" > /dev/null
ls | jq -r .name | grep -c "Shell Plans"`;

  test.beforeEach(async ({ page }) => {
    await setupScriptedToolCallMocks(
      page,
      [{ tool: 'sh', args: { script: SCRIPT, description: TITLE } }],
      'I made the folder.',
    );
    await enableAIForTesting(page);
    await before({ page });
  });

  test('a script the assistant runs changes the drive, and the page and the server have it', async ({
    page,
  }) => {
    await sendChatMessage(page, 'Make a folder for the plans');

    const chat = page.getByTestId('ai-sidebar');
    await expect(chat.getByText(TITLE).first()).toBeVisible({
      timeout: 15_000,
    });
    await expect(chat.getByText('I made the folder.')).toBeVisible({
      timeout: 30_000,
    });

    // The folder the script made is in the open page, without a reload.
    await expect(
      page.getByTestId('sidebar').getByText('Shell Plans'),
    ).toBeVisible();

    // The call shows the script and what it printed.
    await chat.getByText(TITLE).first().click();
    await expect(chat.getByText('create --class folder')).toBeVisible();
    await expect(chat.locator('pre').nth(1)).toHaveText('1');

    // Signed and sent like any other edit: the server has both commits.
    await waitForSynced(page);
    const onServer = await page.evaluate(async () => {
      const folder = [...window.store.resources.values()].find(
        r => r.get('https://atomicdata.dev/properties/name') === 'Shell Plans',
      )!;
      const fetched = await window.store.fetchResourceFromServer(
        folder.subject,
        { noWebSocket: true },
      );

      return {
        error: fetched.error?.message,
        description: fetched.get(
          'https://atomicdata.dev/properties/description',
        ),
      };
    });
    expect(onServer).toEqual({
      error: undefined,
      description: 'Made by a script',
    });
  });
});

/** What Qwen wrote to clean up a row that never existed: every row goes. */
const DESTROY_ALL = (table: string) =>
  `for s in $(ls ${table} | jq -r '."@id"'); do destroy "$s"; done 2>/dev/null`;

test.describe('AI deletes', () => {
  let results: { toolResults: string[] };
  let table = '';

  const tries = async (page: Page, script: () => string, reply: string) => {
    results = await setupScriptedToolCallMocks(
      page,
      [
        {
          tool: 'sh',
          args: () => ({ script: script(), description: 'Cleaning up' }),
        },
      ],
      reply,
    );
  };

  /** A table with seven rows, which the person made. */
  const makeTrainings = (page: Page) =>
    page.evaluate(async () => {
      const { store } = window;
      const p = (name: string) => `https://atomicdata.dev/properties/${name}`;
      const drive = store.getDrive()!;

      const make = async (
        parent: string,
        isA: string,
        propVals: Record<string, string>,
      ) => {
        const made = await store.newResource({ parent, isA, propVals });
        await made.save();

        return made.subject;
      };

      const rowClass = await make(
        drive,
        'https://atomicdata.dev/classes/Class',
        {
          [p('shortname')]: 'training',
          [p('description')]: 'One training',
        },
      );
      const made = await make(drive, 'https://atomicdata.dev/classes/Table', {
        [p('name')]: 'Trainingen',
        [p('classtype')]: rowClass,
      });
      for (let i = 1; i <= 7; i++)
        await make(made, rowClass, { [p('name')]: `Training ${i}` });

      return made;
    });

  const rowsOf = (page: Page) =>
    page.evaluate(
      subject =>
        [...window.store.resources.values()].filter(
          each =>
            each.get('https://atomicdata.dev/properties/parent') === subject &&
            each.title.startsWith('Training '),
        ).length,
      table,
    );

  for (const hosted of [false, true])
    test(`asks once about all rows of a loop, on ${hosted ? 'a hosted drive' : 'a drive no server hosts'}`, async ({
      page,
    }) => {
      await tries(page, () => DESTROY_ALL(table), 'So I left them.');
      await enableAIForTesting(page);
      await before({ page });

      if (!hosted) {
        const drive = await page.evaluate(async () => {
          const made = await window.store.createDrive('Zonder server', {
            personal: false,
            unhosted: true,
          });

          return made.subject;
        });
        await openSubject(page, drive);
        await page
          .getByRole('button', { name: 'Set as current drive' })
          .click();
        await expect(currentDriveTitle(page)).toHaveText('Zonder server');
      }

      table = await makeTrainings(page);
      if (hosted) await waitForSynced(page);
      const chat = page.getByTestId('ai-sidebar');
      const question = page.getByTestId('delete-question');
      const dialog = page.getByRole('dialog').filter({ has: question });

      await sendChatMessage(page, 'Clean up your test row');
      await expect(
        dialog.getByRole('heading', { name: 'Move 7 items to the Trash?' }),
      ).toBeVisible({ timeout: 30_000 });
      await expect(question.getByRole('listitem')).toHaveCount(6);
      await expect(question).toContainText('Training 1');
      await expect(question).toContainText('and 2 more');
      expect(await rowsOf(page)).toBe(7);

      await dialog.getByRole('button', { name: 'Cancel' }).click();
      await expect(chat.getByText('So I left them.')).toBeVisible();
      await expect(question).toHaveCount(0);
      expect(results.toolResults.at(-1)).toContain(
        'the user was asked and said no. 7 resources are still there',
      );
      expect(await rowsOf(page)).toBe(7);

      // Asked for it now: one question about the table, with what is in it.
      await tries(page, () => `destroy ${table}`, 'It is in the Trash.');
      await sendChatMessage(page, 'Delete the whole table');
      await expect(
        dialog.getByRole('heading', { name: 'Move "Trainingen" to the' }),
      ).toBeVisible({ timeout: 30_000 });
      await expect(question).toContainText('7 rows in it');
      await dialog.getByRole('button', { name: 'Cancel' }).click();
      await expect(chat.getByText('It is in the Trash.')).toBeVisible();

      await tries(page, () => DESTROY_ALL(table), 'They are gone.');
      await sendChatMessage(page, 'Delete all trainings');
      await dialog.getByRole('button', { name: 'Move to Trash' }).click();
      await expect(chat.getByText('They are gone.')).toBeVisible();
      expect(results.toolResults.at(-1)).toContain(
        'The user agreed. 7 resources are now in the Trash',
      );
      expect(await rowsOf(page)).toBe(0);
    });

  test('takes away what it made itself without a question', async ({
    page,
    browserDiagnostics,
  }) => {
    expectCodeFrame(browserDiagnostics);
    results = await setupScriptedToolCallMocks(
      page,
      [
        {
          tool: 'sh',
          args: {
            script: 'create --class folder name="Kladblok" | jq -r \'."@id"\'',
            description: 'Making a folder',
          },
        },
        {
          tool: 'run_code',
          args: ([made]: string[]) => ({
            code: `return await tools.sh({ script: 'destroy ${made.trim().split('\n')[0]}', description: 'Removing it' });`,
          }),
        },
      ],
      'Made and removed.',
    );
    await enableAIForTesting(page);
    await before({ page });
    await sendChatMessage(page, 'Try to make a folder');
    await expect(
      page.getByTestId('ai-sidebar').getByText('Made and removed.'),
    ).toBeVisible({ timeout: 30_000 });
    expect(results.toolResults.at(-1)).toContain(
      'You made this in this conversation, so the user was not asked. 1 resource is now in the Trash',
    );
    await expect(page.getByTestId('sidebar').getByText('Kladblok')).toHaveCount(
      0,
    );
  });
});

test.describe('AI document edit', () => {
  const document = { subject: '' };

  test.beforeEach(async ({ page }) => {
    await setupScriptedToolCallMocks(
      page,
      [
        {
          tool: 'edit_document_resource',
          args: () => ({
            subject: document.subject,
            instruction: 'I rewrite the first paragraph.',
            edit: '<edit type="block">First paragraph, by the assistant.</edit>',
          }),
        },
      ],
      'I rewrote the first paragraph.',
      [
        {
          op: 'replace',
          path: '/content/0/content/0/text',
          value: 'First paragraph, by the assistant.',
        },
      ],
    );
    await enableAIForTesting(page);
    await before({ page });
  });

  test('an edit to a document is saved at once; Undo takes it back and keeps what was typed after it', async ({
    page,
  }) => {
    await newResource('document', page);
    await editTitle('Plan for the assistant', page);
    const editor = page.getByLabel('Rich Text Editor');
    await expect(editor.locator('p').first()).toBeVisible({ timeout: 30_000 });
    await editor.focus();
    await page.keyboard.type('First paragraph.');
    await page.keyboard.press('Enter');
    await page.keyboard.type('Second paragraph.');
    await waitForSynced(page);
    document.subject = await getCurrentSubject(page);

    /** The document's text, in this page or as the server has it. */
    const body = (fromServer: boolean) =>
      page.evaluate(
        async ([subject, remote]) => {
          const resource = remote
            ? await window.store.fetchResourceFromServer(subject as string, {
                noWebSocket: true,
              })
            : await window.store.getResource(subject as string);

          return JSON.stringify(resource.getLoroDoc()?.getMap('doc').toJSON());
        },
        [document.subject, fromServer] as const,
      );

    await sendChatMessage(page, 'Rewrite the first paragraph');
    await expect(
      page
        .getByTestId('ai-sidebar')
        .getByText('I rewrote the first paragraph.'),
    ).toBeVisible({ timeout: 30_000 });

    // Saved without anyone accepting it: the server has the edit.
    await expect.poll(() => body(false)).toContain('by the assistant');
    await waitForSynced(page);
    expect(await body(true)).toContain('by the assistant');

    // The page's bar offers to undo it or keep it.
    const bar = page.locator('nav', {
      has: page.getByTestId('navbar-search'),
    });
    await expect(bar.getByText('Saved', { exact: true })).toBeVisible();
    await expect(bar.getByRole('button', { name: 'Keep' })).toBeVisible();

    // The person types on, in another paragraph, and that is saved too.
    await editor.locator('p').last().click();
    await page.keyboard.press('End');
    await page.keyboard.type(' Typed later.');
    await expect.poll(() => body(false)).toContain('Typed later.');
    await waitForSynced(page);
    expect(await body(true)).toContain('Typed later.');

    await bar.getByRole('button', { name: 'Undo' }).click();
    await expect(bar.getByRole('button', { name: 'Keep' })).not.toBeVisible();
    await expect(editor.locator('p').first()).toHaveText('First paragraph.');
    await expect(editor.locator('p').last()).toHaveText(
      'Second paragraph. Typed later.',
    );
    await waitForSynced(page);
    const onServer = await body(true);
    expect(onServer).not.toContain('by the assistant');
    expect(onServer).toContain('First paragraph.');
    expect(onServer).toContain('Typed later.');
  });
});

test.describe('AI Tools', () => {
  // Shared across beforeEach and test body; safe because tests run serially.
  let toolState: Awaited<ReturnType<typeof setupAIToolCallMocks>>;

  test.beforeEach(async ({ page }) => {
    // setupAIToolCallMocks registers route intercepts including /models which
    // fires on page load — must be called before before() / page.goto().
    toolState = await setupAIToolCallMocks(page);
    await enableAIForTesting(page);
    await before({ page });
  });

  test('tool calls create/edit/read a resource and show the review UI', async ({
    page,
  }) => {
    toolState.driveUrl = await page.evaluate(() => window.store.getDrive()!);

    await sendChatMessage(
      page,
      'Create a resource, edit it, then read it back',
    );

    // Each script renders a message bubble in the chat as it executes, titled
    // with the model's own description of it.
    await expect(
      page.getByText('Creating AI Test Bookmark').first(),
    ).toBeVisible({ timeout: 15_000 });

    await expect(
      page.getByText(/Editing.*AI Test Bookmark/).first(),
    ).toBeVisible({ timeout: 10_000 });

    await expect(
      page.getByText(/Reading.*AI Test Bookmark/).first(),
    ).toBeVisible({ timeout: 10_000 });

    // Wait for the full tool-call chain to complete and the final text to appear.
    await expect(
      page.getByText('Done! I created, edited, and read back the resource.'),
    ).toBeVisible({ timeout: 30_000 });

    // The script's edit is saved, and shown for review with an undo:
    // onResourceEdited → reportAIEdit → floating button.
    const reviewButton = page.getByRole('button', { name: /Review \d+ edit/ });
    await expect(reviewButton).toBeVisible({ timeout: 10_000 });

    // Open the review dialog.
    await reviewButton.click();
    await expect(
      page.getByRole('heading', { name: 'Review Edits' }),
    ).toBeVisible();

    const edited = () =>
      page.evaluate(
        () =>
          [...window.store.resources.values()].filter(
            r =>
              r.get('https://atomicdata.dev/properties/description') ===
              'Updated by AI',
          ).length,
      );
    await expect(page.getByText('Saved', { exact: true })).toBeVisible();
    expect(await edited()).toBe(1);

    // Undo takes the edit back with a new change and ends the review.
    await page.getByTitle('Undo').click();
    await expect(
      page.getByRole('heading', { name: 'Review Edits' }),
    ).not.toBeVisible();
    await expect.poll(edited).toBe(0);
    await waitForSynced(page);
  });
});

test.describe('AI Compacting', () => {
  test.beforeEach(async ({ page }) => {
    await setupAICompactMocks(page);
    await enableAIForTesting(page);
    await page.addInitScript(() => {
      if (
        window !== window.top ||
        !['http:', 'https:'].includes(window.location.protocol)
      )
        return;

      localStorage.setItem(
        'atomic.ai.showFollowUpPrompts',
        JSON.stringify(false),
      );
    });
    await before({ page });
  });

  test('manual /compact trims context sent to the model', async ({ page }) => {
    test.setTimeout(180_000);

    const sendTimeout = 120_000;

    await sendChatMessage(page, FIRST_USER, { timeout: sendTimeout });
    await expect(page.getByText(FIRST_RESPONSE)).toBeVisible({
      timeout: 15_000,
    });

    await sendChatMessage(page, '/compact', { timeout: sendTimeout });
    await expect(page.getByText('Context compacted')).toBeVisible({
      timeout: 15_000,
    });

    await sendChatMessage(page, AFTER_COMPACT_USER, { timeout: sendTimeout });
    await expect(page.getByText('Compact context OK')).toBeVisible({
      timeout: 15_000,
    });

    const sidebar = page.getByTestId('ai-sidebar');
    const summaryMessageRow = sidebar.locator('[data-summary-message]');
    await summaryMessageRow.hover();
    await summaryMessageRow.getByTitle('Delete Message').click();
    await expect(page.getByText('Context compacted')).not.toBeVisible({
      timeout: 15_000,
    });
    await expect(page.getByText(FIRST_USER)).toBeVisible({ timeout: 15_000 });
    await expect(page.getByText(FIRST_RESPONSE)).toBeVisible({
      timeout: 15_000,
    });

    await sendChatMessage(page, AFTER_UNCOMPACT_USER, { timeout: sendTimeout });
    await expect(page.getByText('Uncompact context OK')).toBeVisible({
      timeout: 15_000,
    });
  });
});
