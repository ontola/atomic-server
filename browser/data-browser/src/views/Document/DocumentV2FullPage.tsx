import { dataBrowser, useLoroDoc, useStore } from '@tomic/react';
import type { ResourcePageProps } from '@views/ResourcePage';
import { DocumentEditor } from './DocumentEditor';
import { useEffect, useMemo, useState } from 'react';
import styled from 'styled-components';
import {
  useCustomContextItems,
  DIVIDER,
} from '@components/ResourceContextMenu';
import { FaFilePdf } from 'react-icons/fa6';
import {
  isYjsMigrationCandidate,
  loroDocHasVisibleContent,
  upgradeDocument,
} from './upgradeDocument';
import { Spinner } from '../../components/Spinner';

export const DocumentV2FullPage: React.FC<ResourcePageProps> = ({
  resource,
}) => {
  const store = useStore();
  const doc = useLoroDoc(resource);

  // In the component so the labels are extracted for translation.
  const customMenuItems = useMemo(
    () => [
      DIVIDER,
      {
        id: 'print-document',
        label: 'Export to PDF',
        helper: 'Print this document to a PDF file',
        icon: <FaFilePdf />,
        onClick: () => window.print(),
      },
    ],
    [],
  );

  useCustomContextItems(customMenuItems);

  const leftoverYjs = isYjsMigrationCandidate(
    resource.get(dataBrowser.properties.documentContent),
    doc ? !loroDocHasVisibleContent(doc) : true,
  );
  const [yjsMigrated, setYjsMigrated] = useState(!leftoverYjs);

  useEffect(() => {
    if (!leftoverYjs || !doc) {
      return;
    }

    let cancelled = false;

    upgradeDocument(resource, store)
      .catch(error => {
        console.error(
          '[upgradeDocument] Yjs leftover migration failed:',
          error,
        );
      })
      .finally(() => {
        if (!cancelled) {
          setYjsMigrated(true);
        }
      });

    return () => {
      cancelled = true;
    };
  }, [doc, leftoverYjs, resource, store]);

  if (doc && !yjsMigrated) return <Spinner centered />;

  return (
    <FullPageWrapper>
      <DocumentEditor id='document-editor' resource={resource} doc={doc}>
        {(title, editor) => (
          <DocumentContainer>
            {title}
            {editor}
          </DocumentContainer>
        )}
      </DocumentEditor>
    </FullPageWrapper>
  );
};

const FullPageWrapper = styled.div`
  background-color: ${p => p.theme.colors.bg};
  display: flex;
  flex: 1;
  flex-direction: column;
  min-height: ${p => p.theme.heights.fullPage};
  box-sizing: border-box;
  @media print {
    min-height: 100vh;
  }
`;

const DocumentContainer = styled.div`
  width: min(100%, ${p => p.theme.containerWidthWide});
  margin: auto;
  display: flex;
  gap: ${p => p.theme.size()};
  flex: 1;
  flex-direction: column;
  padding: ${p => p.theme.size(7)};
  h1 {
    margin-bottom: 0;
  }
  @media (max-width: ${props => props.theme.containerWidthWide}) {
    padding: ${p => p.theme.size()};
  }
`;
