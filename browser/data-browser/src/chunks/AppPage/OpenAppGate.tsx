import { useEffect, useId, useState, type PropsWithChildren } from 'react';
import { styled } from 'styled-components';
import { useCurrentAgent, useResource, useStore, useTitle } from '@tomic/react';
import { canonicalizeScheme } from '@tomic/lib';
import { Button } from '@tomic/ui/components/Button';
import { ContainerNarrow } from '@tomic/ui/components/Containers';
import { LoaderBlock } from '@tomic/ui/components/Loader';
import { Column, Row } from '@tomic/ui/components/Row';
import { findAppOrigin } from './ownApp';

const STORAGE_KEY = 'atomic.openedApps';

interface OpenAppGateProps {
  app: string;
  drive: string;
}

/**
 * Starts an app of the person's own right away, and any other one after they
 * chose to open it. Until then `children` is not rendered, so nothing of the
 * app runs or is asked for. The choice is kept per app and per account.
 */
export function OpenAppGate({
  app,
  drive,
  children,
}: PropsWithChildren<OpenAppGateProps>): React.JSX.Element {
  const [agent] = useCurrentAgent();
  const account = agent?.subject ?? '';
  const choice = choiceKey(app, account);

  return (
    // Keyed, so another app, drive or account starts over. Within one key an
    // app that started stays started, whatever arrives later.
    <Gate
      key={`${choice} ${canonicalizeScheme(drive)}`}
      app={app}
      drive={drive}
      account={account}
      choice={choice}
    >
      {children}
    </Gate>
  );
}

function Gate({
  app,
  drive,
  account,
  choice,
  children,
}: PropsWithChildren<
  OpenAppGateProps & { account: string; choice: string }
>): React.JSX.Element {
  const store = useStore();
  const [state, setState] = useState<'checking' | 'asking' | 'open'>(() =>
    readChoices().includes(choice) ? 'open' : 'checking',
  );
  const [driveName, setDriveName] = useState<string>();

  useEffect(() => {
    if (state !== 'checking') return;
    let live = true;

    void findAppOrigin(store, app, drive, account).then(origin => {
      if (!live) return;
      setDriveName(origin.driveName);
      setState(origin.own ? 'open' : 'asking');
    });

    return () => {
      live = false;
    };
  }, [store, app, drive, account, state]);

  if (state === 'open') return <>{children}</>;
  if (state === 'checking') return <LoaderBlock />;

  const open = () => {
    saveChoice(choice);
    setState('open');
  };

  return <OpenAppQuestion app={app} driveName={driveName} onOpen={open} />;
}

function OpenAppQuestion({
  app,
  driveName,
  onOpen,
}: {
  app: string;
  driveName?: string;
  onOpen: () => void;
}): React.JSX.Element {
  const [title] = useTitle(useResource(app));
  const titleId = useId();

  return (
    <ContainerNarrow role='region' aria-labelledby={titleId}>
      <Column>
        <Heading id={titleId}>Open “{title}”?</Heading>
        {driveName && <Muted>From the drive “{driveName}”</Muted>}
        <Text>
          Someone else may have made this app. Once open, it can read everything
          you can read, also in your other drives. Only open it if you trust who
          made it.
        </Text>
        <Row>
          <Button onClick={onOpen}>Open app</Button>
        </Row>
      </Column>
    </ContainerNarrow>
  );
}

const choiceKey = (app: string, account: string) =>
  JSON.stringify([canonicalizeScheme(app), canonicalizeScheme(account)]);

function readChoices(): string[] {
  try {
    const saved: unknown = JSON.parse(
      localStorage.getItem(STORAGE_KEY) ?? '[]',
    );

    return Array.isArray(saved)
      ? saved.filter(key => typeof key === 'string')
      : [];
  } catch {
    return [];
  }
}

function saveChoice(choice: string) {
  try {
    localStorage.setItem(
      STORAGE_KEY,
      JSON.stringify([...new Set([...readChoices(), choice])]),
    );
  } catch {
    // Storage is blocked or full: the choice then holds for this view only.
  }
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
