import { test, expect } from '@playwright/test';
import { before, expandAdvancedMenu } from './test-utils';
import {
  enableAIForTesting,
  sendChatMessage,
  setupScriptedToolCallMocks,
} from './ai-mock';
import { publishWebsite } from './website-publish';

// The model is scripted, but these are the real Assistant tools and Atomic writes.
test('Assistant creates and redesigns a website using existing table content', async ({
  page,
}) => {
  test.slow();
  let rowSubject = '';
  let otherSubject = '';
  let documentSubject = '';
  const pageOf = (title: string, main: string) =>
    `<!doctype html><html lang="en"><head><title>${title}</title><link rel="stylesheet" href="/style.css"></head><body><nav><a href="/">Home</a> <a href="/about/">About the garden</a></nav><main>${main}</main></body></html>`;
  const sources = () => ({
    'index.html': pageOf(
      'Field notes',
      `<h1>Field notes</h1><p data-resource="${rowSubject}"><span data-field="Name"></span></p><p data-resource="${otherSubject}"><span data-field="Name"></span></p>`,
    ),
    'about/index.html': pageOf(
      'About the garden',
      `<h1>About the garden</h1><article data-document="${documentSubject}"></article>`,
    ),
    'style.css':
      'body { margin: 0; padding: 1.5rem; color: #23301f; background: #f5f3eb; font-family: Georgia, serif; }',
  });

  const websiteFrom = (results: string[]) => {
    for (const result of results) {
      const match = /"website"\s*:\s*"([^"]+)"/.exec(result);
      if (match) return match[1];
    }

    throw new Error('Assistant did not return a website.');
  };

  const state = await setupScriptedToolCallMocks(
    page,
    [
      { tool: 'create_website', args: () => ({ name: 'Field notes' }) },
      {
        tool: 'update_website',
        args: results => ({ website: websiteFrom(results), files: sources() }),
      },
      {
        tool: 'describe_website',
        args: results => ({ website: websiteFrom(results) }),
      },
      {
        tool: 'update_website',
        args: results => ({
          website: websiteFrom(results),
          edits: [
            {
              file: 'index.html',
              old: '<h1>Field notes</h1>',
              new: '<h1>The garden notebook</h1>',
            },
          ],
          name: 'The garden notebook',
        }),
      },
    ],
    'The website design is ready to preview.',
  );
  await enableAIForTesting(page);
  await before({ page });
  await page
    .getByRole('button', { name: 'New Document', exact: true })
    .first()
    .click();
  await page
    .locator('#document-editor')
    .fill(
      'A small garden can change the rhythm of a day. We collect practical growing notes for balconies, windowsills and city plots. Start with one plant, watch what changes, and keep a notebook. These notes are edited in Atomic; each website release preserves the version we chose to share.',
    );
  documentSubject = new URL(page.url()).searchParams.get('subject')!;
  expect(documentSubject).toBeTruthy();
  const fixture = await page.evaluate(async () => {
    const store = window.store;
    const name = 'https://atomicdata.dev/properties/name';
    const table = await store.newResource({
      parent: store.getDrive(),
      isA: ['https://atomicdata.dev/classes/Table'],
      propVals: {
        [name]: 'Garden notes',
        'https://atomicdata.dev/properties/classtype':
          'https://atomicdata.dev/classes/Resource',
      },
    });
    await table.save();
    const row = await store.newResource({
      parent: table.subject,
      propVals: {
        [name]: 'Sow spinach in September',
        'https://atomicdata.dev/properties/description':
          'PRIVATE FIELD MUST NOT EXPORT',
      },
    });
    await row.save();
    const unrelated = await store.newResource({
      parent: table.subject,
      propVals: { [name]: 'PRIVATE ROW MUST NOT EXPORT' },
    });
    await unrelated.save();
    const other = await store.newResource({
      parent: table.subject,
      propVals: { [name]: 'Grow rosemary on a sunny balcony' },
    });
    await other.save();

    return { row: row.subject, other: other.subject };
  });
  rowSubject = fixture.row;
  otherSubject = fixture.other;
  // No chat was open in this tab yet, so the panel has to be opened before the
  // chat input exists. `sendChatMessage` does that, and waits out vector
  // indexing and toasts.
  await sendChatMessage(
    page,
    'Make a website from my garden notes and refine the design.',
  );
  await expect(
    page.getByText('The website design is ready to preview.'),
  ).toBeVisible({ timeout: 60000 });
  expect(state.toolResults.at(-1)).toContain('"status":"ok"');
  const subject = await page.evaluate(() => {
    let found = '';
    window.store.resources.forEach(resource => {
      if (
        resource.get('https://atomicdata.dev/properties/name') ===
        'The garden notebook'
      )
        found = resource.subject;
    });

    return found;
  });
  expect(subject).toBeTruthy();
  await page.goto(
    `${new URL(page.url()).origin}/app/show?subject=${encodeURIComponent(subject)}`,
  );
  await expect(
    page.getByRole('button', { name: 'Publish', exact: true }),
  ).toBeEnabled({ timeout: 30000 });
  // The page load brought the open chat back. Close it to work on the site.
  const panel = page.getByTestId('ai-sidebar');
  await panel.getByRole('button', { name: 'Close AI Sidebar' }).click();
  await expect(panel).not.toHaveAttribute('data-open');
  // The page still moves while the panel slides away, which closes a menu.
  await expect(panel).toHaveCSS('width', '0px');
  await page.getByRole('button', { name: 'More', exact: true }).click();
  await expandAdvancedMenu(page);
  await expect(page.getByTestId('menu-item-website-download')).toBeEnabled({
    timeout: 30000,
  });
  await page.getByRole('button', { name: 'More', exact: true }).click();
  const preview = page.frameLocator('iframe[title="Website preview"]');
  await expect(
    preview.getByRole('heading', { name: 'The garden notebook', exact: true }),
  ).toBeVisible();
  await expect(preview.getByText('Sow spinach in September')).toBeVisible();
  await expect(preview.getByText('PRIVATE FIELD MUST NOT EXPORT')).toHaveCount(
    0,
  );
  await expect(preview.getByText('PRIVATE ROW MUST NOT EXPORT')).toHaveCount(0);
  await preview
    .getByRole('link', { name: 'About the garden', exact: true })
    .click();
  await expect(
    preview.getByRole('heading', { name: 'About the garden', exact: true }),
  ).toBeVisible();
  await preview.getByRole('link', { name: 'Home', exact: true }).click();
  await expect(preview.getByText('Sow spinach in September')).toBeVisible();
  await publishWebsite(page);
  // What the public gets, read from the server: the chosen rows and fields only.
  const publicFiles = await page.evaluate(async () => {
    const { hostingRequest } = window.atomicE2E.hostingClient;
    const project = new URL(location.href).searchParams.get('subject')!;
    const status = await hostingRequest(window.store, project);
    const { files } = await hostingRequest<{ files: Record<string, string> }>(
      window.store,
      project,
      `/preview/${status.state!.active}`,
    );

    return JSON.stringify(files);
  });
  expect(publicFiles).toContain('Sow spinach in September');
  expect(publicFiles).not.toMatch(/PRIVATE (FIELD|ROW)/);
  const [siteDownload] = await Promise.all([
    page.waitForEvent('download'),
    websiteAction(page, 'website-download'),
  ]);
  await siteDownload.saveAs(test.info().outputPath('garden-site.zip'));

  // Asking for a change next to the website leaves the page as it is.
  await page
    .locator('iframe[title="Website preview"]')
    .evaluate((frame: HTMLIFrameElement) => {
      frame.contentDocument!.body.setAttribute('data-same-page', '');
    });
  await websiteAction(page, 'website-design');
  await expect(panel).toHaveAttribute('data-open');
  await expect(preview.locator('body[data-same-page]')).toHaveCount(1);
});

async function websiteAction(
  page: import('@playwright/test').Page,
  id: string,
) {
  const item = page.getByTestId('menu-item-' + id);

  if (!(await item.isVisible())) {
    // The website actions sit behind the menu's Advanced toggle.
    if (!(await page.getByTestId('menu-item-advanced').isVisible()))
      await page.getByRole('button', { name: 'More', exact: true }).click();
    if (!(await item.isVisible())) await expandAdvancedMenu(page);
  }

  await item.click();
}
