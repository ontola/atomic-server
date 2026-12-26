import { useEffect, useId, useState, type PropsWithChildren } from 'react';
import { styled } from 'styled-components';
import { useResource, useStore, useTitle } from '@tomic/react';
import { Button } from '@tomic/ui/components/Button';
import { ContainerNarrow } from '@tomic/ui/components/Containers';
import { LoaderBlock } from '@tomic/ui/components/Loader';
import { Column, Row } from '@tomic/ui/components/Row';
import type { AppCode } from './appCode';
import { readOpenedCode, saveOpenedCode } from './openedApps';
import { findAppOrigin, findLastEditor } from './ownApp';

interface OpenAppGateProps {
  app: string;
  drive: string;
  /** The signed-in account; empty when there is none. */
  account: string;
  /** The table it is a tab of, or the page it shows, which it may read. */
  place?: string;
  /** What `children` runs. Mount a new gate for other code. */
  code: AppCode;
  /** The person agreed, but `code` can no longer be loaded: get it again. */
  onExpired: () => void;
}

/**
 * Starts the code the account agreed to before, and that of an app only the
 * account itself can change. Asks about any other, and does not render
 * `children` until then, so nothing of the app runs or is answered. Once
 * started, an app stays started.
 */
export function OpenAppGate({
  app,
  drive,
  place,
  account,
  code,
  onExpired,
  children,
}: PropsWithChildren<OpenAppGateProps>): React.JSX.Element {
  const store = useStore();
  const { hash, resource } = code;
  const [opened] = useState(() => readOpenedCode(app, account));
  const [state, setState] = useState<'checking' | 'asking' | 'open'>(() =>
    hash && opened === hash ? 'open' : 'checking',
  );
  const [driveName, setDriveName] = useState<string>();

  useEffect(() => {
    if (state !== 'checking') return;
    let live = true;

    void findAppOrigin(store, { app, code: resource, drive }, account).then(
      origin => {
        if (!live) return;
        setDriveName(origin.driveName);

        if (origin.own && hash && !opened) {
          saveOpenedCode(app, account, hash);
          setState('open');
        } else setState('asking');
      },
    );

    return () => {
      live = false;
    };
  }, [store, app, resource, drive, account, hash, opened, state]);

  if (state === 'open') return <>{children}</>;
  if (state === 'checking') return <LoaderBlock />;

  const open = () => {
    if (hash) saveOpenedCode(app, account, hash);
    if (code.expiresAt && Date.now() > code.expiresAt) onExpired();
    else setState('open');
  };

  return (
    <OpenAppQuestion
      app={app}
      driveName={driveName}
      place={place}
      changed={hash && opened ? { code: resource, account } : undefined}
      onOpen={open}
    />
  );
}

function OpenAppQuestion({
  app,
  driveName,
  place,
  changed,
  onOpen,
}: {
  app: string;
  driveName?: string;
  place?: string;
  /** Set when the account opened the app before, with other code. */
  changed?: { code: string; account: string };
  onOpen: () => void;
}): React.JSX.Element {
  const [title] = useTitle(useResource(app));
  const titleId = useId();

  return (
    <ContainerNarrow role='region' aria-labelledby={titleId}>
      <Column>
        <Heading id={titleId}>
          {changed ? <>Open “{title}” again?</> : <>Open “{title}”?</>}
        </Heading>
        {driveName && <Muted>From the drive “{driveName}”</Muted>}
        {changed ? (
          <>
            <Text>The code of this app changed since you last opened it.</Text>
            <LastEdit {...changed} />
            <CanRead place={place} />
            <Text>Only open it if you trust who changed it.</Text>
          </>
        ) : (
          <>
            <Text>Someone else may have made this app.</Text>
            <CanRead place={place} />
            <Text>Only open it if you trust who made it.</Text>
          </>
        )}
        <Row>
          <Button onClick={onOpen}>Open app</Button>
        </Row>
      </Column>
    </ContainerNarrow>
  );
}

/** What the app can read once it is open (`AppReads`). */
function CanRead({ place }: { place?: string }): React.JSX.Element {
  return place ? (
    <CanReadHere place={place} />
  ) : (
    <Text>
      It can read its own data, and what you already let it read. It asks you
      before it reads anything else.
    </Text>
  );
}

function CanReadHere({ place }: { place: string }): React.JSX.Element {
  const [title] = useTitle(useResource(place));

  return (
    <Text>
      It can read its own data, “{title}” with everything in it, and what you
      already let it read. It asks you before it reads anything else.
    </Text>
  );
}

/** Information only: the last edit does not have to be the one that changed the code. */
function LastEdit({
  code,
  account,
}: {
  code: string;
  account: string;
}): React.JSX.Element {
  const store = useStore();
  const [name, setName] = useState<string>();

  useEffect(() => {
    let live = true;
    void findLastEditor(store, code, account).then(found => {
      if (live) setName(found);
    });

    return () => {
      live = false;
    };
  }, [store, code, account]);

  return name ? (
    <Text>The last edit we know of is by {name}.</Text>
  ) : (
    <Text>We can&apos;t tell who changed it.</Text>
  );
}

const Heading = styled.h2`
  margin: 0;
  overflow-wrap: anywhere;
`;

const Text = styled.p`
  margin: 0;
  overflow-wrap: anywhere;
`;

const Muted = styled(Text)`
  color: ${p => p.theme.colors.textLight};
`;
