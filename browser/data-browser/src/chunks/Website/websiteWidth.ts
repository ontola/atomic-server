// @wc-ignore-file
import type { Store } from '@tomic/lib';
import type { WebsiteProblem } from './cleanWebsite';
import { previewHtml } from './previewHtml';
import { websiteAssetUrls } from './websiteAssetUrls';
import type { WebsiteArtifact } from './websiteExport';

/** The screen of a phone, in CSS pixels. */
const WIDTH = 390;
const LOAD_MS = 5000;

const describe = (element: Element): string => {
  const names = [...element.classList].map(name => `.${name}`).join('');
  const text = element.textContent?.trim().replace(/\s+/g, ' ').slice(0, 40);

  return `<${element.localName}${element.id ? `#${element.id}` : ''}${names}>${text ? ` ("${text}")` : ''}`;
};

/** The element that makes a page wider than its frame, if one does. */
export function widerThanScreen(doc: Document): string | undefined {
  const width = doc.documentElement.clientWidth;
  if (doc.documentElement.scrollWidth <= width + 1) return undefined;

  const sticksOut = (element: Element) =>
    element.getBoundingClientRect().right > width + 1;
  const scrolls = (element: Element | null): boolean =>
    !!element &&
    element !== doc.body &&
    (doc.defaultView!.getComputedStyle(element).overflowX !== 'visible' ||
      scrolls(element.parentElement));
  const elements = [...doc.body.querySelectorAll('*')].filter(
    element => !scrolls(element.parentElement),
  );
  // The outermost one, or else the text in it that does not wrap.
  const culprit =
    elements.find(sticksOut) ??
    elements.findLast(element => element.scrollWidth > element.clientWidth + 1);

  return describe(culprit ?? doc.body);
}

/** Lays out every page as on a phone, out of sight, and says what is too wide. */
export async function checkWebsiteWidth(
  store: Store,
  artifact: Pick<WebsiteArtifact, 'files' | 'assets' | 'project' | 'pages'>,
): Promise<WebsiteProblem[]> {
  const { urls, revoke } = await websiteAssetUrls(store, artifact);
  const frame = document.createElement('iframe');
  frame.setAttribute('sandbox', 'allow-same-origin');
  frame.setAttribute('aria-hidden', 'true');
  frame.tabIndex = -1;
  frame.style.cssText = `position:fixed;left:-10000px;top:0;width:${WIDTH}px;height:844px;border:0;visibility:hidden`;
  const problems: WebsiteProblem[] = [];

  try {
    for (const { file } of artifact.pages) {
      const loaded = new Promise<boolean>(resolve => {
        frame.onload = () => resolve(true);
        setTimeout(() => resolve(false), LOAD_MS);
      });
      frame.srcdoc = previewHtml(artifact, file, urls);
      if (!frame.isConnected) document.body.append(frame);
      if (!(await loaded) || !frame.contentDocument) continue;

      const wide = widerThanScreen(frame.contentDocument);
      if (wide)
        problems.push({
          level: 'warning',
          file,
          message: `On a phone (${WIDTH} pixels wide) ${wide} sticks out sideways.`,
        });
    }
  } finally {
    frame.remove();
    revoke();
  }

  return problems;
}
