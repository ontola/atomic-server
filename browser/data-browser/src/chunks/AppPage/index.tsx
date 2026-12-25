import { styled } from 'styled-components';
import type { Resource } from '@tomic/react';
import { useOwningOrOpenDrive } from '@tomic/resource-ui/hooks/useOwningDrive';
import { LoaderBlock } from '@tomic/ui/components/Loader';
import { AppFrame } from './AppFrame';

/**
 * An app opens to its view.
 *
 * By name, not by class: the App resource points at its entry point, so none
 * of the class resolution, view slots or precedence rules the class-to-view
 * path needs apply here.
 */
export function AppPage({
  resource,
}: {
  resource: Resource;
}): React.JSX.Element {
  // The app's own drive: its schema, view token and agent are found under it,
  // whichever drive is open.
  const drive = useOwningOrOpenDrive(resource.subject);

  if (!drive) {
    return <LoaderBlock />;
  }

  return (
    <PageWrapper>
      <AppFrame app={resource.subject} drive={drive} />
    </PageWrapper>
  );
}

/**
 * A resource shown by the packaged view that is its class's default view.
 *
 * The same frame as an app's own page, told which resource it is showing
 * (`getData()` answers `{ resource }`), so a plugin can give a class a page
 * of its own without a server module.
 */
export function AppResourcePage({
  app,
  drive,
  resource,
}: {
  app: string;
  drive: string;
  resource: string;
}): React.JSX.Element {
  return (
    <PageWrapper>
      <AppFrame app={app} drive={drive} resource={resource} />
    </PageWrapper>
  );
}

/**
 * An app gets the whole page.
 *
 * Not ContainerFull: its bottom padding exists so a scrolling column of
 * resources clears the navigation bar, but a frame cannot grow into padding —
 * it would just leave a strip of empty page under an app that had already run
 * out of room. No padding either: the app draws its own edges, and a margin
 * the app cannot remove only gets in its way.
 */
const PageWrapper = styled.div`
  display: flex;
  flex-direction: column;
  height: 100%;
  min-height: 0;
`;
