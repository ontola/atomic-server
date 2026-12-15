import { lazy, Suspense, useState } from 'react';
import { styled } from 'styled-components';
import type { useFileInfo } from '@tomic/resource-ui/hooks/useFile';
import { TextPreview } from '@tomic/resource-ui/views/File/TextPreview';
import { getFilePreviewKind } from '@tomic/resource-ui/views/File/fileTypeUtils';
import { useFilePreviewSizeLimit } from '@tomic/resource-ui/hooks/useFilePreviewSizeLimit';
import { Button } from '@tomic/ui/components/Button';
import { ImageViewer } from '../../components/ImageViewer';
import { displayFileSize } from './displayFileSize';

const PDFViewer = lazy(() => import('../../chunks/PDFViewer'));

interface FilePreviewProps {
  subject: string;
  file: ReturnType<typeof useFileInfo>;
  view?: 'page' | 'card';
}

export function FilePreview(props: FilePreviewProps) {
  // Loading a large file is a choice for this source only.
  return (
    <Preview key={`${props.subject}:${props.file.downloadUrl}`} {...props} />
  );
}

function Preview({ subject, file, view = 'page' }: FilePreviewProps) {
  const [ignoreSizeLimit, setIgnoreSizeLimit] = useState(false);
  const limit = useFilePreviewSizeLimit();

  if (file.loading) {
    return <NoPreview>Loading...</NoPreview>;
  }

  const { downloadUrl, mimeType, bytes } = file;
  const kind = getFilePreviewKind(
    file,
    view,
    ignoreSizeLimit ? Infinity : limit,
  );

  switch (kind) {
    case 'too-large':
      return (
        <NoPreview>
          <p>
            Preview hidden because the file is larger than{' '}
            {displayFileSize(limit)}.
          </p>
          <Button type='button' onClick={() => setIgnoreSizeLimit(true)}>
            Load anyway ({displayFileSize(bytes)})
          </Button>
        </NoPreview>
      );
    case 'image':
      return <StyledImageViewer src={downloadUrl} subject={subject} />;
    case 'video':
      return (
        // eslint-disable-next-line jsx-a11y/media-has-caption
        <video controls width='100%'>
          <source src={downloadUrl} type={mimeType} />
          {"Sorry, your browser doesn't support embedded videos."}
        </video>
      );
    case 'audio':
      return (
        // eslint-disable-next-line jsx-a11y/media-has-caption
        <audio controls>
          <source src={downloadUrl} type={mimeType} />
        </audio>
      );
    case 'text':
      return (
        <StyledTextPreview downloadUrl={downloadUrl} mimeType={mimeType} />
      );
    case 'pdf':
      return (
        <Suspense>
          <PDFViewer url={downloadUrl} />
        </Suspense>
      );
    default:
      return <NoPreview>No preview available</NoPreview>;
  }
}

const StyledImageViewer = styled(ImageViewer)`
  width: 100%;
`;

const NoPreview = styled.div`
  display: grid;
  place-items: center;
  text-align: center;
  border: 1px solid ${({ theme }) => theme.colors.bg2};
  border-radius: ${({ theme }) => theme.radius};
  background-color: ${({ theme }) => theme.colors.bg1};
  min-height: 8rem;
  padding: 1rem;
  gap: 0.5rem;

  p {
    margin: 0;
  }
`;

const StyledTextPreview = styled(TextPreview)`
  width: 100%;
  border: 1px solid ${({ theme }) => theme.colors.bg2};
  background-color: ${({ theme }) => theme.colors.bg};
  border-radius: ${({ theme }) => theme.radius};
  padding: ${({ theme }) => theme.margin}rem;
`;
