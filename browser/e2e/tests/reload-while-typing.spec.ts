import { dataBrowser, core } from '@tomic/lib';
import { test, expect } from './fixtures';
import { before, openSubject } from './test-utils';

// Around the 500 ms typing debounce: waiting for it, saving, and saved.
const PAUSES = [0, 300, 520, 700];

test.describe('reload right after typing (#2013)', () => {
  test.beforeEach(before);

  for (const [name, className, unhosted] of [
    ['a hosted document', 'document', false],
    ['an unhosted document', 'document', true],
    ['an unhosted meeting', 'meeting', true],
  ] as const) {
    test(`${name} keeps the text, or the browser asks first`, async ({
      page,
    }) => {
      test.slow();
      const subject = await page.evaluate(
        async ({ isA, nameProp, unhosted: local }) => {
          const store = window.store;
          const parent = local
            ? (
                await store.createDrive('Browser-only workspace', {
                  personal: false,
                  unhosted: true,
                })
              ).subject
            : store.getDrive();
          const doc = await store.newResource({
            parent,
            isA,
            propVals: { [nameProp]: 'Reload' },
          });
          await doc.save();
          store.notifyResourceManuallyCreated(doc);

          return doc.subject;
        },
        {
          isA: dataBrowser.classes[className],
          nameProp: core.properties.name,
          unhosted,
        },
      );
      let asked = false;
      page.on('dialog', async dialog => {
        asked ||= dialog.type() === 'beforeunload';
        await dialog.accept();
      });
      await openSubject(page, subject);
      const editor = page.getByLabel('Rich Text Editor');

      for (const pause of PAUSES) {
        const text = `typed${pause}`;
        await editor.click();
        await page.keyboard.press('ControlOrMeta+End');
        await page.keyboard.type(` ${text}`);
        await page.waitForTimeout(pause);
        asked = false;
        await page.reload();
        await expect(editor).toBeVisible({ timeout: 30_000 });

        // "Leave" can still lose it; losing it without the question cannot.
        if (!asked) await expect(editor).toContainText(text);
      }
    });
  }
});
