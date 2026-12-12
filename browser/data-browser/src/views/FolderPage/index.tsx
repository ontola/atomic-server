import {
  classes,
  dataBrowser,
  useCanWrite,
  useString,
  type DataBrowser,
} from '@tomic/react';
import { FaList, FaTableCellsLarge } from 'react-icons/fa6';
import { styled } from 'styled-components';
import { EditableTitle } from '@tomic/resource-ui/components/EditableTitle';
import { ResourceCoverImage } from '@tomic/resource-ui/components/ResourceDecorations';
import { Column, Row } from '@tomic/ui/components/Row';
import { FileDropZone } from '../../components/forms/FileDropzone/FileDropzone';
import { QuickCreateRow } from '../../components/NewInstanceButton';
import { SegmentedControl } from '../../components/SegmentedControl';
import { useLocalStorage } from '../../hooks/useLocalStorage';
import type { ResourcePageProps } from '../ResourcePage';
import { FolderContents } from './FolderContents';

const { grid, list } = classes.displayStyles;

export function FolderPage({
  resource,
}: ResourcePageProps<DataBrowser.Folder>) {
  const [preferences, setPreferences] = useLocalStorage<Record<string, string>>(
    'folderDisplayPrefs',
    {},
  );
  const [defaultStyle] = useString(
    resource,
    dataBrowser.properties.displayStyle,
  );
  const showGrid = (preferences[resource.subject] ?? defaultStyle) === grid;
  const canEdit = useCanWrite(resource);

  return (
    <>
      <ResourceCoverImage resource={resource} />
      <FullPageWrapper>
        <Row justify='space-between' align='flex-start'>
          <EditableTitle resource={resource} withDecorations />
          <SegmentedControl
            aria-label='Folder layout'
            options={[
              { value: list, label: 'List View', icon: <FaList /> },
              { value: grid, label: 'Grid View', icon: <FaTableCellsLarge /> },
            ]}
            value={showGrid ? grid : list}
            onChange={style =>
              setPreferences(prev => ({ ...prev, [resource.subject]: style }))
            }
          />
        </Row>
        <FileDropZone parentResource={resource}>
          <FolderContents parent={resource.subject} grid={showGrid} />
          {canEdit && <CreateRow parent={resource.subject} showShortcuts />}
        </FileDropZone>
      </FullPageWrapper>
    </>
  );
}

const CreateRow = styled(QuickCreateRow)`
  margin-top: 1rem;
  flex-wrap: wrap;
`;

const FullPageWrapper = styled(Column)`
  min-height: ${p => p.theme.heights.fullPage};
  width: min(1300px, 100%);
  margin-inline: auto;
  padding: ${p => p.theme.size()};
  padding-bottom: ${p => p.theme.heights.floatingSearchBarPadding};
`;
