import { core, useArray, useResource, useString } from '@tomic/react';
import type { Resource } from '@tomic/react';
import { useOwningOrOpenDrive } from '@tomic/resource-ui/hooks/useOwningDrive';
import { useAppBuilding } from '@chunks/AppPage/useAppBuilding';
import { Spinner } from './Spinner';
import { styled } from 'styled-components';

/** A quiet sign next to the name of an app that is still being built. */
export function AppBuildingSign({ resource }: { resource: Resource }) {
  const [isA] = useArray(resource, core.properties.isA);
  // Every drive has a class of its own for apps, all with this shortname.
  const [shortname] = useString(useResource(isA[0]), core.properties.shortname);

  return shortname === 'app' ? <Sign app={resource.subject} /> : null;
}

function Sign({ app }: { app: string }) {
  const state = useAppBuilding(app, useOwningOrOpenDrive(app));

  if (state !== 'building') return null;

  return (
    <Quiet role='img' aria-label='Still being built' title='Still being built'>
      <Spinner size='1rem' inheritColor />
    </Quiet>
  );
}

const Quiet = styled.span`
  display: inline-flex;
  flex-shrink: 0;
  margin-inline-start: auto;
  color: ${p => p.theme.colors.textLight};
`;
