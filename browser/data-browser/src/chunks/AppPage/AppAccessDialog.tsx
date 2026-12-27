import { useEffect, useState } from 'react';
import { styled } from 'styled-components';
import { useResource, useStore, useTitle } from '@tomic/react';
import { useOwningOrOpenDrive } from '@tomic/resource-ui/hooks/useOwningDrive';
import { Dialog, useDialog } from '@tomic/resource-ui/components/Dialog/index';
import { SimpleErrorBlock } from '@tomic/resource-ui/components/ErrorLook';
import { ResourceInline } from '@tomic/resource-ui/views/ResourceInline/index';
import { Button } from '@tomic/ui/components/Button';
import { LoaderInline } from '@tomic/ui/components/Loader';
import { Column } from '@tomic/ui/components/Row';
import { serverName } from '@views/PluginView/useRequestPermissionDialog';
import { useStoredPluginGrants } from '@views/PluginView/useStoredPluginGrants';
import { revokeAppTable, tablesOfApp } from './appTableAccess';
import { sameSubject } from './tableQuestions';

/** What the person lets an app read, change and contact outside its own data, to
 *  take it back. */
export function AppAccessDialog({
  app,
  onClosed,
}: {
  app: string;
  onClosed: () => void;
}): React.JSX.Element {
  const [title] = useTitle(useResource(app));
  // The key `AppFrame` keeps what it can read under.
  const drive = useOwningOrOpenDrive(app);
  const [dialogProps, show, close] = useDialog({
    bindShow: open => {
      if (!open) onClosed();
    },
  });

  useEffect(() => {
    show();
  }, [show]);

  return (
    <Dialog {...dialogProps} width='32rem'>
      <Dialog.Title>
        <h1>What “{title}” can read and change</h1>
      </Dialog.Title>
      <Dialog.Content>
        {drive ? (
          <Column>
            <AppAccess app={app} drive={drive} />
            <AppServers app={app} drive={drive} />
          </Column>
        ) : (
          <LoaderInline />
        )}
      </Dialog.Content>
      <Dialog.Actions>
        <Button onClick={() => close(true)}>Done</Button>
      </Dialog.Actions>
    </Dialog>
  );
}

function AppAccess({
  app,
  drive,
}: {
  app: string;
  drive: string;
}): React.JSX.Element {
  const store = useStore();
  const { grants, setGrants } = useStoredPluginGrants(app, 'read', drive);
  const { allowed, allowAll } = grants;
  /** From the rights on the tables, so it shows what is really allowed. */
  const [tables, setTables] = useState<string[]>();
  const [failure, setFailure] = useState<string>();
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    let live = true;
    tablesOfApp(store, { drive, app }).then(
      found => {
        if (live) setTables(found);
      },
      (e: Error) => {
        if (live) setFailure(e.message);
      },
    );

    return () => {
      live = false;
    };
  }, [store, drive, app, attempt]);

  // Without the tables there is no whole list to show, or to take back from.
  if (!tables && failure)
    return (
      <Column gap='0.5rem'>
        <Text>Could not load what this app can change.</Text>
        <SimpleErrorBlock>{failure}</SimpleErrorBlock>
        <Retry
          subtle
          onClick={() => {
            setFailure(undefined);
            setAttempt(n => n + 1);
          }}
        >
          Try again
        </Retry>
      </Column>
    );

  if (!tables) return <LoaderInline />;

  const isChanged = (subject: string) =>
    tables.some(table => sameSubject(table, subject));
  const readOnly = allowed.filter(subject => !isChanged(subject));

  /** All of it: an app that may change a table may read it. */
  const remove = async (subject: string) => {
    setFailure(undefined);

    try {
      if (isChanged(subject))
        await revokeAppTable(store, { drive, app, table: subject });
      setTables(all => all?.filter(each => !sameSubject(each, subject)));
      if (allowed.some(each => sameSubject(each, subject)))
        setGrants({
          ...grants,
          allowed: allowed.filter(each => !sameSubject(each, subject)),
        });
    } catch (e) {
      setFailure((e as Error).message);
    }
  };

  const isEmpty = !allowAll && !readOnly.length && !tables.length;

  return (
    <Column gap='0.5rem'>
      {isEmpty && !failure && (
        <Text>
          Only its own data. When it needs anything else of yours, you are asked
          first.
        </Text>
      )}
      {!isEmpty && <Text>Besides its own data:</Text>}
      {/* Only a packaged view can ask for this. */}
      {allowAll && (
        <Item>
          <Name>Everything that you can read</Name>
          <Button
            subtle
            onClick={() => setGrants({ allowAll: false, allowed })}
          >
            Remove access
          </Button>
        </Item>
      )}
      {!isEmpty && (
        <List>
          {tables.map(subject => (
            <Place key={subject} subject={subject} onRemove={remove}>
              Can read it, and add, change and delete rows
            </Place>
          ))}
          {!allowAll &&
            readOnly.map(subject => (
              <Place key={subject} subject={subject} onRemove={remove}>
                Can read it, on this device
              </Place>
            ))}
        </List>
      )}
      {failure && <SimpleErrorBlock>{failure}</SimpleErrorBlock>}
    </Column>
  );
}

/**
 * The other servers it may make Atomic contact, if any. Kept on this device, so
 * they show and can be taken back when the tables could not be loaded.
 */
function AppServers({
  app,
  drive,
}: {
  app: string;
  drive: string;
}): React.JSX.Element | null {
  const { grants, setGrants } = useStoredPluginGrants(app, 'contact', drive);
  const { allowed } = grants;

  if (allowed.length === 0) return null;

  return (
    <Column gap='0.5rem'>
      <Text>You let it contact these servers:</Text>
      <List>
        {allowed.map(origin => (
          <Item key={origin} as='li'>
            <Name>{serverName(origin)}</Name>
            <Button
              subtle
              onClick={() =>
                setGrants({
                  ...grants,
                  allowed: allowed.filter(other => other !== origin),
                })
              }
            >
              Remove access
            </Button>
          </Item>
        ))}
      </List>
    </Column>
  );
}

function Place({
  subject,
  onRemove,
  children,
}: React.PropsWithChildren<{
  subject: string;
  onRemove: (subject: string) => Promise<void>;
}>): React.JSX.Element {
  const [busy, setBusy] = useState(false);

  const remove = () => {
    setBusy(true);
    void onRemove(subject).finally(() => setBusy(false));
  };

  return (
    <Item as='li'>
      <Name>
        <ResourceInline subject={subject} />
        <Hint>{children}</Hint>
      </Name>
      <Button
        subtle
        onClick={remove}
        loading={busy ? 'Remove access' : undefined}
      >
        Remove access
      </Button>
    </Item>
  );
}

const Text = styled.p`
  margin: 0;
`;

const Retry = styled(Button)`
  align-self: flex-start;
`;

const List = styled.ul`
  list-style: none;
  margin: 0;
  padding: 0;
`;

const Item = styled.div`
  margin: 0;
  display: flex;
  align-items: center;
  justify-content: space-between;
  flex-wrap: wrap;
  gap: ${p => p.theme.size(2)};
  padding: ${p => p.theme.size(1)} 0;
`;

const Name = styled.div`
  min-width: 0;
  overflow-wrap: anywhere;
`;

const Hint = styled.p`
  margin: 0;
  color: ${p => p.theme.colors.textLight};
  font-size: 0.9rem;
`;
