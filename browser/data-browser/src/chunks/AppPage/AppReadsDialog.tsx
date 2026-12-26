import { useEffect } from 'react';
import { styled } from 'styled-components';
import { useResource, useTitle } from '@tomic/react';
import { useOwningOrOpenDrive } from '@tomic/resource-ui/hooks/useOwningDrive';
import { Dialog, useDialog } from '@tomic/resource-ui/components/Dialog/index';
import { ResourceInline } from '@tomic/resource-ui/views/ResourceInline/index';
import { Button } from '@tomic/ui/components/Button';
import { Column, Row } from '@tomic/ui/components/Row';
import { serverName } from '@views/PluginView/useRequestPermissionDialog';
import { useStoredPluginGrants } from '@views/PluginView/useStoredPluginGrants';

/** What the person lets an app read and contact, to take it back. */
export function AppReadsDialog({
  app,
  onClosed,
}: {
  app: string;
  onClosed: () => void;
}): React.JSX.Element {
  const [title] = useTitle(useResource(app));
  const [dialogProps, show, close] = useDialog({
    bindShow: open => {
      if (!open) onClosed();
    },
  });

  useEffect(() => {
    show();
  }, [show]);

  return (
    <Dialog {...dialogProps}>
      <Dialog.Title>
        <h1>What “{title}” can read</h1>
      </Dialog.Title>
      <Dialog.Content>
        <Column>
          <AppReads app={app} />
          <AppContacts app={app} />
        </Column>
      </Dialog.Content>
      <Dialog.Actions>
        <Button onClick={() => close(true)}>Done</Button>
      </Dialog.Actions>
    </Dialog>
  );
}

function AppReads({ app }: { app: string }): React.JSX.Element {
  // The key `AppFrame` keeps them under.
  const drive = useOwningOrOpenDrive(app);
  const { grants, setGrants } = useStoredPluginGrants(app, 'read', drive);
  const { allowed, allowAll } = grants;

  // Only a packaged view can ask for this.
  if (allowAll)
    return (
      <Row center justify='space-between'>
        <Text>You let it read everything that you can read.</Text>
        <Button subtle onClick={() => setGrants({ allowAll: false, allowed })}>
          Remove
        </Button>
      </Row>
    );

  if (allowed.length === 0)
    return (
      <Text>It can only read its own data. It asks you for anything else.</Text>
    );

  return (
    <Column gap='0.5rem'>
      <Text>Besides its own data, you let it read these on this device:</Text>
      <List>
        {allowed.map(subject => (
          <Row key={subject} as='li' center justify='space-between'>
            <ResourceInline subject={subject} />
            <Button
              subtle
              onClick={() =>
                setGrants({
                  ...grants,
                  allowed: allowed.filter(other => other !== subject),
                })
              }
            >
              Remove
            </Button>
          </Row>
        ))}
      </List>
    </Column>
  );
}

/** The other servers it may make Atomic contact, if any. */
function AppContacts({ app }: { app: string }): React.JSX.Element | null {
  const drive = useOwningOrOpenDrive(app);
  const { grants, setGrants } = useStoredPluginGrants(app, 'contact', drive);
  const { allowed } = grants;

  if (allowed.length === 0) return null;

  return (
    <Column gap='0.5rem'>
      <Text>You let it contact these servers:</Text>
      <List>
        {allowed.map(origin => (
          <Row key={origin} as='li' center justify='space-between'>
            <Text>{serverName(origin)}</Text>
            <Button
              subtle
              onClick={() =>
                setGrants({
                  ...grants,
                  allowed: allowed.filter(other => other !== origin),
                })
              }
            >
              Remove
            </Button>
          </Row>
        ))}
      </List>
    </Column>
  );
}

const Text = styled.p`
  margin: 0;
  overflow-wrap: anywhere;
`;

const List = styled.ul`
  list-style: none;
  margin: 0;
  padding: 0;
  display: grid;
  gap: 0.5rem;
`;
