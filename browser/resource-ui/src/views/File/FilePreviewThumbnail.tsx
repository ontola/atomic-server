import { resourceTheme } from '../../theme.js';
import {
  BLOB,
  CHUNKS,
  Resource,
  server,
  useString,
  useValue,
} from '@tomic/react';
import { FaTriangleExclamation } from 'react-icons/fa6';
import { useFilePreviewSizeLimit } from '../../hooks/useFilePreviewSizeLimit.js';
import { useFileImageTransitionStyles } from './useFileImageTransitionStyles.js';
import { useFileInfo } from '../../hooks/useFile.js';
import { Thumbnail } from '../../components/Thumbnail.js';
import { getFilePreviewKind, normalizedMimeType } from './fileTypeUtils.js';
import { styled } from 'styled-components';
import { InnerWrapper } from '../FolderPage/GridItem/components.js';
import { TextPreview } from './TextPreview.js';
import { ErrorBoundary } from '../../components/ErrorBoundary.js';
import { Row } from '@tomic/ui/components/Row';

import { useContext, type JSX } from 'react';
import { MayLoadFileContext, useMayLoadFile } from './MayLoadFileContext.js';

interface FilePreviewThumbnailProps {
  resource: Resource;
  /** For a Markdown file, see `Markdown`. */
  remoteImages?: 'load' | 'link';
}

export function FilePreviewThumbnail(
  props: FilePreviewThumbnailProps,
): JSX.Element {
  const Preview = useContext(MayLoadFileContext)
    ? FilePreviewIfAllowed
    : FilePreviewThumbnailInner;

  return (
    <ErrorBoundary
      key={props.resource.subject}
      FallBackComponent={() => (
        <TextWrapper $error>
          <Row gap='1ch' center>
            <FaTriangleExclamation />
            Could not display file preview.
          </Row>
        </TextWrapper>
      )}
    >
      <Preview {...props} />
    </ErrorBoundary>
  );
}

/** Decides before `useFileInfo`, which can contact the address already. */
function FilePreviewIfAllowed({
  resource,
}: FilePreviewThumbnailProps): JSX.Element {
  const [address] = useString(resource, server.properties.downloadUrl);
  const [blob] = useValue(resource, BLOB);
  const [chunks] = useValue(resource, CHUNKS);
  const mayLoad = useMayLoadFile(address, blob, chunks);

  if (mayLoad === undefined) return <TextWrapper>Loading...</TextWrapper>;

  if (!mayLoad)
    return <TextWrapper>This file is on another server</TextWrapper>;

  return <FilePreviewThumbnailInner resource={resource} remoteImages='link' />;
}

function FilePreviewThumbnailInner({
  resource,
  remoteImages,
}: FilePreviewThumbnailProps): JSX.Element {
  const file = useFileInfo(resource);
  const previewSizeLimit = useFilePreviewSizeLimit();
  const transitionStyles = useFileImageTransitionStyles(resource.subject);

  if (file.loading) {
    return <TextWrapper>Loading...</TextWrapper>;
  }

  const { downloadUrl, mimeType } = file;
  const kind = getFilePreviewKind(file, 'thumbnail', previewSizeLimit);

  if (kind === 'too-large') {
    return <TextWrapper>Too large for preview</TextWrapper>;
  }

  if (kind === 'image') {
    // The responsive image component requires an exact MIME match.
    if (mimeType !== normalizedMimeType(mimeType)) {
      return (
        <InnerWrapper>
          <ImagePreview
            alt=''
            loading='lazy'
            src={downloadUrl}
            style={transitionStyles}
          />
        </InnerWrapper>
      );
    }

    return <Thumbnail subject={resource.subject} style={transitionStyles} />;
  }

  if (kind === 'text') {
    return (
      <StyledTextPreview
        nestedInLink
        remoteImages={remoteImages}
        downloadUrl={downloadUrl}
        mimeType={mimeType}
      />
    );
  }

  return <TextWrapper>No preview available</TextWrapper>;
}

const ImagePreview = styled.img`
  width: 100%;
  height: 100%;
  object-fit: cover;
`;

const TextWrapper = styled(InnerWrapper)<{ $error?: boolean }>`
  display: grid;
  place-items: center;
  padding: 0.5rem;
  text-align: center;
  color: ${p =>
    p.$error
      ? resourceTheme(p.theme).colors.alert
      : resourceTheme(p.theme).colors.textLight};
`;

const StyledTextPreview = styled(TextPreview)`
  padding: ${p => resourceTheme(p.theme).size()};
  color: ${p => resourceTheme(p.theme).colors.textLight};
  font-size: 0.875rem;
  line-height: 1.4;
  margin: 0;

  :is(h1, h2, h3, h4, h5, h6) {
    font-size: 1rem;
    line-height: 1.25;
    margin-bottom: 0.5rem;
  }
`;
