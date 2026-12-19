import { before } from './session-fixtures';
import { test, expect } from './session-fixtures';
import { FRONTEND_URL } from './test-utils';
import {
  enableAIForTesting,
  sendChatMessage,
  setupScriptedToolCallMocks,
  type ScriptedToolCall,
} from './ai-mock';

/**
 * The assistant's table tools, exercised end to end: the LLM is scripted, but
 * the tools themselves really run against the store. This is the acceptance
 * test the plan asks for — could an assistant build and then *adapt* a mini-app
 * with only these tools?
 */

/** The table subject out of a `create_table…` tool result. */
function tableFromResults(results: string[]): string {
  for (const result of results) {
    const match = /"table"\s*:\s*"([^"]+)"/.exec(result);

    if (match) {
      return match[1];
    }
  }

  throw new Error(`No table subject in tool results: ${results.join(' | ')}`);
}

test.describe('assistant table tools', () => {
  test('builds a table from a template, then adapts it', async ({ page }) => {
    test.slow();

    const script: ScriptedToolCall[] = [
      // 1. Start from the catalogue rather than re-deriving a schema.
      { tool: 'list_table_templates', args: {} },
      {
        tool: 'create_table_from_template',
        args: () => ({ template: 'time-tracker', name: 'Consulting hours' }),
      },
      // 2. Iterate: a column the template didn't have.
      {
        tool: 'add_table_columns',
        args: results => ({
          table: tableFromResults(results),
          columns: [{ name: 'Rate', type: 'number' }],
        }),
      },
      // 3. Configure a view in place: sort it, and total the new column.
      {
        tool: 'configure_view',
        args: results => ({
          table: tableFromResults(results),
          view: 'All entries',
          sortByColumn: 'Rate',
          sortDesc: true,
          aggregates: [{ function: 'sum', column: 'Rate' }],
        }),
      },
      // 4. Read the configuration back, with the recipe the prompt gives.
      {
        tool: 'sh',
        args: results => ({
          description: 'Reading the table',
          script: `t=${tableFromResults(results)}
cat "$t" | jq '{name, classtype, default: .["table-default-view"]}'
cat $(cat "$t" | jq -r '.["table-views"][]') | jq -c 'with_entries(select(.key | test("^(@id|name|view-)")))'
c=$(cat "$t" | jq -r .classtype)
cat $(cat "$c" | jq -r '(.requires // []) + (.recommends // []) | .[]') | jq -c '{id: .["@id"], name, shortname, datatype}'`,
        }),
      },
    ];

    const state = await setupScriptedToolCallMocks(
      page,
      script,
      'Built and adapted the table.',
    );

    await enableAIForTesting(page);
    await before({ page });

    await sendChatMessage(page, 'Make me a timesheet and add a rate column');

    await expect(page.getByText('Built and adapted the table.')).toBeVisible({
      timeout: 60_000,
    });

    const results = state.toolResults.join('\n');

    // The template's own columns came along...
    expect(results).toContain('Project');
    // ...the added column exists and reported its subject...
    expect(results).toContain('Rate');
    // ...configure_view answered with the view as it is now...
    expect(results).toContain('All entries');
    expect(results).toContain('sortBy');
    expect(results).toContain('aggregates');

    // ...and the script read the table back: its views with what
    // configure_view just set, and its columns by name.
    const read = state.toolResults[state.toolResults.length - 1];
    expect(read).toContain('"name": "Consulting hours"');
    expect(read).toMatch(/"name":"All entries".*"view-sort-desc":true/);
    expect(read).toMatch(/"view-aggregates":\[\{"function":"sum"/);
    expect(read).toMatch(/"name":"Timer".*"view-kind":"timer"/);
    expect(read).toMatch(
      /"name":"Rate","shortname":"rate","datatype":"[^"]*integer"/,
    );
    expect(read).not.toContain('last-commit');

    // And the table really is configured: open it and look. Addressed by subject
    // (the tool results carry shortened refs, and the sidebar lists lazily).
    const subject = await page.evaluate(() => {
      type StoredResource = {
        subject: string;
        get?: (property: string) => unknown;
      };
      let found = '';
      window.store.resources.forEach((resource: StoredResource) => {
        if (
          resource?.get?.('https://atomicdata.dev/properties/name') ===
          'Consulting hours'
        ) {
          found = resource.subject;
        }
      });

      return found;
    });
    expect(subject).not.toBe('');

    await page.goto(
      `${FRONTEND_URL}/app/show?subject=${encodeURIComponent(subject)}`,
    );
    await expect(page.getByRole('tab', { name: 'All entries' })).toBeVisible({
      timeout: 15_000,
    });
    await page.getByRole('tab', { name: 'All entries' }).click();

    await expect(
      page.getByRole('button', { name: 'Rate', exact: true }),
    ).toBeAttached({ timeout: 15_000 });
    // The total the assistant configured is rendered in the table's footer,
    // under the column it describes.
    await expect(page.getByTestId('table-totals')).toContainText('Sum', {
      timeout: 15_000,
    });
  });
  test('a dashboard is read back with cat, as the prompt says', async ({
    page,
  }) => {
    const dashboardFromResults = (results: string[]) =>
      /"dashboard"\s*:\s*"([^"]+)"/.exec(results.join('\n'))![1];

    const state = await setupScriptedToolCallMocks(
      page,
      [
        {
          tool: 'create_table_from_template',
          args: () => ({ template: 'time-tracker', name: 'Studio hours' }),
        },
        {
          tool: 'create_dashboard',
          args: results => ({
            name: 'Studio overview',
            blocks: [
              { kind: 'text', title: 'About', text: 'Hours this month.' },
              {
                kind: 'stat',
                title: 'Entries',
                table: tableFromResults(results),
                view: 'All entries',
                measure: { function: 'count' },
              },
            ],
          }),
        },
        {
          tool: 'sh',
          args: results => ({
            description: 'Reading the dashboard',
            script: `d=${dashboardFromResults(results)}
cat "$d" | jq -c '{name, blocks: .["dashboard-blocks"], layout: .["dashboard-layout"]}'
cat $(cat "$d" | jq -r '.["dashboard-blocks"][]') | jq -c 'with_entries(select(.key | test("^(@id|name|block-)")))'`,
          }),
        },
      ],
      'Made the dashboard.',
    );

    await enableAIForTesting(page);
    await before({ page });
    await sendChatMessage(page, 'Make a dashboard for the studio hours');
    await expect(page.getByText('Made the dashboard.')).toBeVisible({
      timeout: 60_000,
    });

    const read = state.toolResults[state.toolResults.length - 1];
    expect(read).toMatch(/"name":"Studio overview","blocks":\["/);
    expect(read).toMatch(/"block-kind":"text".*"name":"About"/);
    expect(read).toMatch(
      /"block-aggregate":.*"block-kind":"stat".*"block-source":".*"block-view":".*"name":"Entries"/,
    );
  });
});
