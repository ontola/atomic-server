import { expect, type FrameLocator, type Page } from '@playwright/test';
import { FRONTEND_URL } from './test-utils';

export interface Bakery {
  site: string;
  /** The row of the sourdough, and the column with its price. */
  row: string;
  price: string;
  document: string;
}

/**
 * A website of two pages with a stylesheet, a row of a table and a document,
 * in the open drive or in a new one that no server hosts.
 */
export async function createBakery(
  page: Page,
  { unhosted = false }: { unhosted?: boolean } = {},
): Promise<Bakery> {
  return page.evaluate(async isUnhosted => {
    const store = window.store;
    const { createWebsite } = window.atomicE2E.websiteModel;
    const { properties } = window.atomicE2E.tomicLib.core;
    const { dataBrowser } = window.atomicE2E.tomicLib;

    if (isUnhosted) {
      const { subject } = await store.createDrive('Bakery at home', {
        personal: false,
        unhosted: true,
      });
      store.setDrive(subject);
    }

    const drive = store.getDrive()!;

    const add = async (
      parent: string,
      isA: string[],
      propVals: Record<string, string | number>,
    ) => {
      const resource = await store.newResource({ parent, isA, propVals });
      await resource.save();

      return resource.subject;
    };

    const price = await add(
      drive,
      [window.atomicE2E.tomicLib.core.classes.property],
      {
        [properties.name]: 'Price',
        [properties.shortname]: 'bread-price',
        [properties.datatype]: 'https://atomicdata.dev/datatypes/float',
        [properties.description]: 'Bread price',
      },
    );
    const table = await add(drive, [dataBrowser.classes.table], {
      [properties.name]: 'Products',
      [properties.classtype]: 'https://atomicdata.dev/classes/Resource',
    });
    const row = await add(table, [], {
      [properties.name]: 'Sourdough',
      [price]: 4.5,
    });
    const document = await add(drive, [dataBrowser.classes.documentV2], {
      [properties.name]: 'Our story',
    });
    const pageOf = (title: string, main: string) =>
      `<!doctype html>
<html lang="nl">
<head><title>${title}</title><link rel="stylesheet" href="/style.css"></head>
<body>
  <nav><a href="/">Home</a> <a href="/about/">About</a></nav>
  <main>${main}</main>
</body>
</html>`;
    const site = await createWebsite(store, drive, {
      version: 2,
      title: 'The bakery',
      files: {
        'index.html': pageOf(
          'The bakery',
          `<h1>Fresh <em>every</em> morning</h1>
    <p id="intro">Bread from Haarlem.</p>
    <dl data-resource="${row}"><dt data-field="Name"></dt><dd data-field="${price}"></dd></dl>
    <article data-document="${document}"></article>
    <footer>See you soon</footer>`,
        ),
        'about/index.html': pageOf('About', '<h1>About us</h1>'),
        // Taller than the window, so that the page scrolls.
        'style.css':
          'body { margin: 0 auto; max-width: 40rem; padding: 1rem; font: 1.1rem/1.6 sans-serif } h1 { min-height: 60vh; font-size: 3rem } article { min-height: 6rem } footer { margin-top: 50vh }',
      },
    });

    return { site: site.subject, row, price, document };
  }, unhosted);
}

/** Opens a website, and waits until it is there. */
export async function openWebsite(
  page: Page,
  site: string,
): Promise<FrameLocator> {
  await page.goto(
    `${FRONTEND_URL}/app/show?subject=${encodeURIComponent(site)}`,
  );
  // The app has to start, read the website and build it.
  await expect(page.getByTitle('Website preview')).toBeVisible({
    timeout: 30_000,
  });

  return page.frameLocator('iframe[title="Website preview"]');
}

export async function startEditing(page: Page) {
  await page.getByRole('button', { name: 'Edit', exact: true }).click();
  await expect(
    page.getByRole('button', { name: /^Change “/ }).first(),
  ).toBeAttached({ timeout: 30_000 });
}

/**
 * Clicks a text on the page. The app has a layer of its own over the frame
 * while the page is edited, which Playwright's own click would refuse.
 */
export async function clickText(page: Page, text: string) {
  let at = { x: 0, y: 0 };
  // Again when a newer version of the page takes its place in between.
  await expect(async () => {
    at = await positionOf(page, text);
  }).toPass({ timeout: 10_000 });
  await page.mouse.click(at.x, at.y);
}

const positionOf = (page: Page, text: string) =>
  page.getByTitle('Website preview').evaluate(
    (element, wanted) => {
      const frame = element as HTMLIFrameElement;
      const doc = frame.contentDocument!;
      const texts = doc.createTreeWalker(doc.body, NodeFilter.SHOW_TEXT);

      while (texts.nextNode()) {
        const node = texts.currentNode as Text;
        const start = node.data.indexOf(wanted);
        if (start < 0) continue;
        const range = doc.createRange();
        range.setStart(node, start);
        range.setEnd(node, start + wanted.length);
        const [rect] = range.getClientRects();
        const box = frame.getBoundingClientRect();

        return {
          x: box.left + rect.left + rect.width / 2,
          y: box.top + rect.top + rect.height / 2,
        };
      }

      throw new Error(`There is no text "${wanted}" on the page.`);
    },
    text,
    { timeout: 5_000 },
  );

/** Replaces the text that is being typed in. */
export async function typeOver(page: Page, text: string) {
  await expect(page.getByRole('textbox', { name: /^Change “/ })).toBeFocused();
  await page.keyboard.press('ControlOrMeta+a');
  await page.keyboard.type(text);
}

/** A file of a website, as it is stored now. */
export const storedFile = (page: Page, site: string, file: string) =>
  page.evaluate(
    async ([subject, name]) => {
      const { readWebsite } = window.atomicE2E.websiteModel;
      const store = window.store;
      const { config } = await readWebsite(
        store,
        store.getDrive()!,
        await store.getResource(subject),
      );

      return config.files[name];
    },
    [site, file],
  );
