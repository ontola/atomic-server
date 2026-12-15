import { AtomicLink } from '@tomic/resource-ui/components/AtomicLink';
import { ErrorBoundary } from '@tomic/resource-ui/components/ErrorBoundary';
import { useFileInfo } from '@tomic/resource-ui/hooks/useFile';
import type { CardViewProps } from '../Card/CardViewProps';
import { ResourceCardLayout } from '../Card/ResourceCardLayout';
import { DownloadButton } from './DownloadButton';
import { FilePreview } from './FilePreview';

export default function FileCard({ resource }: CardViewProps) {
  return (
    <ErrorBoundary
      key={resource.subject}
      FallBackComponent={() => (
        <>
          <AtomicLink subject={resource.subject}>{resource.title}</AtomicLink>
          <div>Can not show file due to invalid data.</div>
        </>
      )}
    >
      <FileCardInner resource={resource} />
    </ErrorBoundary>
  );
}

function FileCardInner({ resource }: CardViewProps) {
  const file = useFileInfo(resource);

  return (
    <ResourceCardLayout
      resource={resource}
      action={<DownloadButton file={file} compact />}
      showTags
    >
      <FilePreview file={file} subject={resource.subject} view='card' />
    </ResourceCardLayout>
  );
}
