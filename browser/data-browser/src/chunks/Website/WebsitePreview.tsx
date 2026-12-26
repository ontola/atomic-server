import { Button } from '@tomic/ui/components/Button';
import { useWebsitePreviewHtml } from './useWebsitePreviewHtml';
import type { WebsiteArtifact } from './renderWebsite';

/**
 * Where a link to another page points. WebKit runs no click handler in a frame
 * without scripts, so the frame loads this empty page and its `load` event,
 * which fires here, says which page was meant.
 */
const PAGE_URL = 'about:blank#';

/** Shows a generated page. No scripts run inside it: the app only reads and changes its DOM. */
export function WebsitePreview({
  artifact,
  pagePath,
  onNavigate,
}: {
  artifact: WebsiteArtifact;
  pagePath: string;
  onNavigate(path: string): void;
}) {
  const html = (
    artifact.files[`${pagePath.slice(1)}index.html`] ??
    artifact.files['index.html']
  ).replace('<script src="website-runtime.js" defer></script>', '');

  const previewHtml = useWebsitePreviewHtml(html, artifact);
  const searchNote = 'Search works on the published site.';

  if (previewHtml.error)
    return (
      <div role='alert'>
        <p>{previewHtml.error}</p>
        <Button subtle onClick={previewHtml.retry}>
          Retry preview
        </Button>
      </div>
    );

  return (
    <iframe
      // A new frame per page: the browser's Back must not step within the frame.
      key={pagePath}
      title='Website preview'
      sandbox='allow-same-origin'
      srcDoc={previewHtml.html}
      onLoad={event => {
        const doc = event.currentTarget.contentDocument;
        if (!doc) return;

        if (doc.URL.startsWith(PAGE_URL)) {
          onNavigate(doc.URL.slice(PAGE_URL.length));

          return;
        }

        for (const link of doc.querySelectorAll('a')) {
          const href = link.getAttribute('href');
          const page = artifact.config.pages.find(
            candidate => `${candidate.path.slice(1)}index.html` === href,
          );

          if (page && page.path !== pagePath) {
            link.href = `${PAGE_URL}${page.path}`;
          } else {
            // Any other address would load in the frame, in place of the page.
            link.style.pointerEvents = 'none';
            link.tabIndex = -1;
          }
        }

        for (const view of doc.querySelectorAll('.snapshot-view')) {
          const note = doc.createElement('p');
          note.textContent = searchNote;
          note.style.opacity = '0.7';
          view.replaceWith(note);
        }
      }}
    />
  );
}
