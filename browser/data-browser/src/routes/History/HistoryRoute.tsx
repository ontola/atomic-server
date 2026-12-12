import { useState, type JSX } from 'react';
import { useCanWrite, useResource, type Version } from '@tomic/react';

import { ContainerNarrow } from '../../components/Containers';
import { useCurrentSubject } from '../../helpers/useCurrentSubject';
import { ErrorLook } from '../../components/ErrorLook';
import { styled } from 'styled-components';
import { useVersions } from './useVersions';
import { toast } from 'react-hot-toast';
import { useNavigateWithTransition } from '../../hooks/useNavigateWithTransition';
import { constructOpenURL } from '../../helpers/navigation';
import { Title } from '@tomic/resource-ui/components/Title';
import { MAIN_CONTAINER } from '@tomic/ui/helpers/containers';
import { Button } from '@tomic/ui/components/Button';
import { Column, Row } from '@tomic/ui/components/Row';
import { VersionDetails } from './VersionDetails';
import { VersionScroller } from './VersionScroller';
import { Main } from '../../components/Main';
import { pathNames } from '../paths';
import { appRoute } from '../RootRoutes';
import { createRoute } from '@tanstack/react-router';

export const HistoryRoute = createRoute({
  path: pathNames.history,
  component: () => <History />,
  getParentRoute: () => appRoute,
});

/** Shows an activity log of previous versions using Loro's OpLog */
function History(): JSX.Element {
  const navigate = useNavigateWithTransition();
  const [subject] = useCurrentSubject();
  const resource = useResource(subject);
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
    if (!selectedVersion || !subject || latest || restoring) return;

    setRestoring(true);

    try {
      await resource.setVersion(selectedVersion);
      navigate(constructOpenURL(subject));
    } catch (e) {
      toast.error(
        `Could not restore version: ${e instanceof Error ? e.message : String(e)}`,
      );
    }

    setRestoring(false);
  }

  if (loading || resource.loading) {
    return (
      <ContainerNarrow>
        <Centered>
          <span>Loading history of {resource.title}...</span>
        </Centered>
      </ContainerNarrow>
    );
  }

  if (error) {
    return (
      <ContainerNarrow>
        <ErrorLook>{error.message}</ErrorLook>
      </ContainerNarrow>
    );
  }

  if (!selectedVersion) {
    return (
      <ContainerNarrow>
        <Centered>
          <span>No history available for this resource.</span>
        </Centered>
      </ContainerNarrow>
    );
  }

  return (
    <Main subject={subject}>
      <HistoryLayout>
        <Title resource={resource} prefix='History of' link />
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
      </HistoryLayout>
    </Main>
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

  > h1 {
    grid-area: title;
  }

  @container ${MAIN_CONTAINER} (max-width: 44rem) {
    grid-template-areas: 'title' 'versions' 'details';
    grid-template-columns: minmax(0, 1fr);
    grid-template-rows: auto auto minmax(0, 1fr);
    min-height: 36rem;
    gap: 0.75rem;

    > h1 {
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
  height: 100dvh;
  min-width: 100%;
`;
