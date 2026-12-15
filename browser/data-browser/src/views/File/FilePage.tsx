import { properties, useCanWrite } from '@tomic/react';

import { styled } from 'styled-components';
import { ContainerWide } from '../../components/Containers';
import { EditableTitle } from '@tomic/resource-ui/components/EditableTitle';
import { ValueForm } from '../../components/forms/ValueForm';
import { Column, Row } from '@tomic/ui/components/Row';
import { useFileInfo } from '@tomic/resource-ui/hooks/useFile';
import { useMediaQuery } from '../../hooks/useMediaQuery';
import { ResourcePageProps } from '../ResourcePage';
import { DownloadButton } from './DownloadButton';
import { ConvertToDocumentButton } from './ConvertToDocumentButton';
import { FilePreview } from './FilePreview';

/** Full page File resource for showing and downloading files */
export function FilePage({ resource }: ResourcePageProps) {
  const file = useFileInfo(resource);
  const canWrite = useCanWrite(resource);
  const wideScreen = useMediaQuery('(min-width: 600px)');

  return (
    <ContainerWide>
      <Column gap='2rem'>
        <Row center justify='space-between' wrapItems>
          <StyledEditableTitle resource={resource} />
          <Row center gap='0.5rem' wrapItems>
            <DownloadButton file={file} compact={!wideScreen} />
            {canWrite && !file.loading && (
              <ConvertToDocumentButton
                resource={resource}
                downloadUrl={file.downloadUrl}
                mimeType={file.mimeType}
              />
            )}
          </Row>
        </Row>
        <ValueForm resource={resource} propertyURL={properties.description} />
        <FilePreview file={file} subject={resource.subject} />
      </Column>
    </ContainerWide>
  );
}

const StyledEditableTitle = styled(EditableTitle)`
  margin: 0;
`;
