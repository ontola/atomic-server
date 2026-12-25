import { lazy, Suspense, useEffect, useState, type JSX } from 'react';
import { styled } from 'styled-components';
import {
  dataBrowser,
  useCanWrite,
  useLoroReady,
  type Resource,
} from '@tomic/react';
import { EditableTitle } from '@tomic/resource-ui/components/EditableTitle';
import { ResourceCoverImage } from '@tomic/resource-ui/components/ResourceDecorations';
import type { LoroDoc } from 'loro-crdt';
import {
  FormattingToolbarToggle,
  TitleRow,
} from '@chunks/RTE/useFormattingToolbarVisible';
import { Spinner } from '@components/Spinner';

const CollaborativeEditor = lazy(
  () => import('@chunks/RTE/CollaborativeEditor'),
);

/** Documents and meetings place their title and editor in different layouts.
 *  Keep controls behind the same loading boundary as the editor they affect. */
export function DocumentEditor({
  resource,
  doc,
  id,
  children,
}: {
  resource: Resource;
  doc: LoroDoc | undefined;
  id: string;
  children: (title: JSX.Element, editor: JSX.Element) => JSX.Element;
}) {
  const canWrite = useCanWrite(resource);

  if (!doc) return <WaitingForDocument key={resource.subject} />;

  const title = (
    <TitleRow>
      <EditableTitle
        resource={resource}
        onCommit={() => document.getElementById(id)?.focus()}
        withDecorations
      />
      {canWrite && <FormattingToolbarToggle />}
    </TitleRow>
  );
  const editor = (
    <CollaborativeEditor
      id={id}
      resource={resource}
      doc={doc}
      property={dataBrowser.properties.documentContent}
      toolbar
    />
  );

  return (
    <Suspense fallback={<Spinner centered />}>
      <ResourceCoverImage resource={resource} />
      {children(title, editor)}
    </Suspense>
  );
}

// Loro may still be loading or its WebAssembly import may have failed.
// The timer is discarded as soon as the document becomes available.
function WaitingForDocument() {
  const loroReady = useLoroReady();
  const [expired, setExpired] = useState(false);

  useEffect(() => {
    if (loroReady) return;

    const timer = setTimeout(() => setExpired(true), 8000);

    return () => clearTimeout(timer);
  }, [loroReady]);

  if (!loroReady && !expired) return <Spinner centered />;

  return (
    <ErrorWrapper role='alert'>
      <h2>Couldn&apos;t open the document editor</h2>
      <p>
        The collaborative editing engine (Loro / WebAssembly) failed to
        initialize in this tab, so the document body can&apos;t be shown.
      </p>
      <p>
        Try reloading the page. If it keeps happening, another tab of this app
        or a browser extension may be blocking WebAssembly, or the tab ran out
        of memory.
      </p>
    </ErrorWrapper>
  );
}

const ErrorWrapper = styled.div`
  width: min(100%, ${p => p.theme.containerWidthWide});
  margin: auto;
  padding: ${p => p.theme.size(7)};
  color: ${p => p.theme.colors.textLight};
  h2 {
    color: ${p => p.theme.colors.alert};
  }
`;
