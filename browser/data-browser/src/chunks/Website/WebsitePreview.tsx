import { Button } from '@tomic/ui/components/Button';
import { linkedPage } from './previewHtml';
import { useWebsitePreviewHtml } from './useWebsitePreviewHtml';
import type { WebsiteArtifact } from './websiteExport';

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
  const previewHtml = useWebsitePreviewHtml(artifact, pagePath);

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
        const page = doc && linkedPage(doc);
        if (page) onNavigate(page);
      }}
    />
  );
}
