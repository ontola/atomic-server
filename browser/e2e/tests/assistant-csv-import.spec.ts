import { test, expect } from './fixtures';
import { before, FRONTEND_URL } from './test-utils';
import {
  enableAIForTesting,
  openAISidebar,
  setupScriptedToolCallMocks,
} from './ai-mock';

/**
 * "Turn this CSV into a table" must cost no tokens for the data: the model is
 * told a mentioned file is a CSV and calls `import_csv_to_table` with its
 * subject; the tool downloads and parses the file in the browser. The rows
 * never appear in anything sent to the model.
 */
const CSV = [
  'Product,Price,Stock',
  'Sourdough,4.5,12',
  'Rye loaf,3.75,7',
  'Baguette,2.25,30',
  '',
].join('\n');

const ROW_VALUES = ['Sourdough', 'Rye loaf', 'Baguette', '3.75', '2.25'];

test.describe('assistant CSV import', () => {
  test.beforeEach(before);

  test('turns a mentioned CSV file into a table without sending its rows to the model', async ({
    page,
  }) => {
    test.slow();

    let fileSubject = '';

    const state = await setupScriptedToolCallMocks(
      page,
      [
        {
          tool: 'import_csv_to_table',
          args: () => ({ file: fileSubject }),
        },
      ],
      'The table is ready.',
    );
    await enableAIForTesting(page);

    fileSubject = await page.evaluate(async (csv: string) => {
      const drive = window.store.getSyncStatus().drive;
      const file = new File([csv], 'bakery-stock.csv', { type: 'text/csv' });
      const subjects = await window.store.uploadFiles([file], drive!);

      return subjects[0] as string;
    }, CSV);
    expect(fileSubject).not.toBe('');

    // The AI settings and mocks are read at page load.
    await page.reload();
    await openAISidebar(page);

    const sidebar = page.getByTestId('ai-sidebar');
    const input = sidebar.locator('[contenteditable="true"]');
    await expect(input).toBeVisible({ timeout: 15_000 });
    await input.click();
    await page.keyboard.type('@');
    await page
      .getByText('Atomic Data', { exact: true })
      .click({ timeout: 15_000 });
    await expect(input).toBeFocused();
    await page.keyboard.type('bakery-stock');
    await page
      .getByText('bakery-stock.csv', { exact: true })
      .last()
      .click({ timeout: 30_000 });
    await page.keyboard.type(' turn this into a table');

    const send = sidebar.getByTitle('Send');
    await expect(send).toBeEnabled({ timeout: 30_000 });
    await page.mouse.move(0, 0);
    await expect(page.locator('[data-rht-toaster] > div')).toHaveCount(0, {
      timeout: 15_000,
    });
    await send.click();

    await expect(page.getByText('The table is ready.')).toBeVisible({
      timeout: 60_000,
    });

    // The model was told what the file is and which tool to call...
    const firstRequest = state.requestBodies[0];
    expect(firstRequest).toContain('import_csv_to_table');
    expect(firstRequest).toContain('bakery-stock.csv');

    // ...and none of the file's data was sent, in any request.
    for (const body of state.requestBodies) {
      for (const value of ROW_VALUES) {
        expect(body, `request leaked "${value}"`).not.toContain(value);
      }
    }

    // The tool answered with a summary only.
    const result = state.toolResults.join('\n');
    expect(result).toContain('Price: decimal');
    expect(result).toContain('Stock: number');
    expect(result).toContain('"rows":3');

    for (const value of ROW_VALUES) {
      expect(result).not.toContain(value);
    }

    const tableSubject = await page.evaluate(() => {
      let found = '';
      window.store.resources.forEach(
        (resource: {
          subject: string;
          get?: (property: string) => unknown;
        }) => {
          if (
            resource?.get?.('https://atomicdata.dev/properties/name') ===
            'bakery-stock'
          ) {
            found = resource.subject;
          }
        },
      );

      return found;
    });
    expect(tableSubject).not.toBe('');

    await page.goto(
      `${FRONTEND_URL}/app/show?subject=${encodeURIComponent(tableSubject)}`,
    );
    await expect(page.getByText('Rye loaf', { exact: true })).toBeVisible({
      timeout: 30_000,
    });
    await expect(page.getByText('Sourdough', { exact: true })).toBeVisible();
    await expect(page.getByText('Baguette', { exact: true })).toBeVisible();
    await expect(
      page.getByRole('button', { name: 'Price', exact: true }),
    ).toBeAttached();
    await expect(
      page.getByRole('button', { name: 'Stock', exact: true }),
    ).toBeAttached();
  });
});
