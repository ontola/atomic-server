import { useState, type JSX } from 'react';
import { useCanWrite, type Version } from '@tomic/react';

import { ErrorLook } from '../../components/ErrorLook';
import { styled } from 'styled-components';
import { useVersions } from './useVersions';
import { toast } from 'react-hot-toast';
import { MAIN_CONTAINER } from '@tomic/ui/helpers/containers';
import { Button } from '@tomic/ui/components/Button';
import { Column, Row } from '@tomic/ui/components/Row';
import { VersionDetails } from './VersionDetails';
import { VersionScroller } from './VersionScroller';
import { pathNames } from '../paths';
import { appRoute } from '../RootRoutes';
import {
  ResourceActionPage,
  type ResourceActionProps,
} from '../ResourceActionPage';
import { createRoute } from '@tanstack/react-router';

export const HistoryRoute = createRoute({
  path: pathNames.history,
  component: () => (
    <ResourceActionPage
      action='history'
      Content={History}
      Layout={HistoryLayout}
    />
  ),
  getParentRoute: () => appRoute,
});

/** Shows an activity log of previous versions using Loro's OpLog */
function History({ resource, goBack }: ResourceActionProps): JSX.Element {
  const canWrite = useCanWrite(resource);
  const { versions, attribution, loading, error } = useVersions(resource);
  const [selection, select] = useState<Version>();
  const [restoring, setRestoring] = useState(false);
  // A new history (e.g. another subject) starts at its latest version.
  const selectedIndex = selection ? versions.indexOf(selection) : -1;
  const index = selectedIndex < 0 ? versions.length - 1 : selectedIndex;
  const selectedVersion = versions[index];
  const latest = index === versions.length - 1;
  const hasDocument =
    versions.at(-1)?.containers.has('doc') ||
    selectedVersion?.containers.has('doc');

  async function restore() {
    if (!selectedVersion || latest || restoring) return;

    setRestoring(true);

    try {
      await resource.setVersion(selectedVersion);
      goBack();
    } catch (e) {
      toast.error(
        `Could not restore version: ${e instanceof Error ? e.message : String(e)}`,
      );
    }

    setRestoring(false);
  }

  if (loading) {
    return (
      <Centered role='status'>Loading history of {resource.title}...</Centered>
    );
  }

  if (error) {
    return (
      <Centered>
        <ErrorLook role='alert'>{error.message}</ErrorLook>
      </Centered>
    );
  }

  if (!selectedVersion) {
    return <Centered>No history available for this resource.</Centered>;
  }

  return (
    <>
      <VersionScroller versions={versions} index={index} onSelect={select} />
      <Details>
        <VersionDetails
          subject={resource.subject}
          selectedVersion={selectedVersion}
          olderVersion={versions[index - 1]}
          attribution={attribution}
        />
        {canWrite && (
          <Row center wrapItems>
            <Button onClick={restore} disabled={latest || restoring}>
              {hasDocument ? 'Restore properties' : 'Restore this version'}
            </Button>
            {hasDocument && <small>Document text stays unchanged.</small>}
          </Row>
        )}
      </Details>
    </>
  );
}

const HistoryLayout = styled.div`
  display: grid;
  grid-template-areas: 'title versions' 'details versions';
  grid-template-columns: minmax(0, 1fr) clamp(16rem, 26%, 21rem);
  grid-template-rows: auto minmax(0, 1fr);
  height: 100%;
  min-height: 28rem;
  padding: ${p => p.theme.size()};
  gap: ${p => p.theme.size()};
  overflow-wrap: anywhere;

  > :first-child {
    grid-area: title;
  }

  @container ${MAIN_CONTAINER} (max-width: 44rem) {
    grid-template-areas: 'title' 'versions' 'details';
    grid-template-columns: minmax(0, 1fr);
    grid-template-rows: auto auto minmax(0, 1fr);
    min-height: 36rem;
    gap: 0.75rem;

    h1 {
      font-size: 1.5rem;
    }
  }
`;

const Details = styled(Column)`
  grid-area: details;
  min-height: 0;
  min-width: 0;
`;

const Centered = styled.div`
  display: grid;
  place-items: center;
  grid-column: 1 / -1;
  grid-row: 2 / -1;
`;
