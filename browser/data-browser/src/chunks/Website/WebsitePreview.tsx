import { Button } from '@tomic/ui/components/Button';
import { useWebsitePreviewHtml } from './useWebsitePreviewHtml';
import type { WebsiteArtifact } from './renderWebsite';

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
      title='Website preview'
      sandbox='allow-same-origin'
      srcDoc={previewHtml.html}
      onLoad={event => {
        const doc = event.currentTarget.contentDocument;
        if (!doc) return;
        doc.addEventListener('click', click => {
          const link = (click.target as Element).closest('a');
          if (!link) return;
          click.preventDefault();
          const href = link.getAttribute('href');
          const page = artifact.config.pages.find(
            candidate => `${candidate.path.slice(1)}index.html` === href,
          );
          if (page) onNavigate(page.path);
        });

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
