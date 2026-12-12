import type { HistoryViewProps } from './HistoryViewProps';
import { styled } from 'styled-components';
import { Button } from '@tomic/ui/components/Button';
import { Column } from '@tomic/ui/components/Row';
import { VersionDetails } from './VersionDetails';
import { VersionScroller } from './VersionScroller';
import {
  Dialog,
  DialogActions,
  DialogContent,
  DialogTitle,
  useDialog,
} from '../../components/Dialog';
import type { Version } from '@tomic/react';

export function HistoryMobileView(props: HistoryViewProps) {
  const { resource, isCurrentVersion, onVersionAccept } = props;
  const [dialogProps, showDialog, closeDialog] = useDialog();

  const handleVersionSelect = (version: Version) => {
    props.onSelectVersion(version);
    showDialog();
  };

  return (
    <>
      <CenteredScroller
        title={`History of ${resource.title}`}
        groupedVersions={props.groupedVersions}
        selectedVersion={props.selectedVersion}
        onSelectVersion={handleVersionSelect}
      />
      <Dialog {...dialogProps}>
        <DialogTitle>
          <h1>Version</h1>
        </DialogTitle>
        <DialogContent>
          <Column fullHeight>
            <VersionDetails {...props} />
          </Column>
        </DialogContent>
        <DialogActions>
          <Button onClick={() => closeDialog(false)} subtle>
            Cancel
          </Button>
          <Button onClick={onVersionAccept} disabled={isCurrentVersion}>
            Restore this version
          </Button>
        </DialogActions>
      </Dialog>
    </>
  );
}

const CenteredScroller = styled(VersionScroller)`
  margin-inline: auto;
`;
