import { describeApp } from '@tomic/lib';
import { useCanWrite, useResource, useStore, useTitle } from '@tomic/react';
import { newContextItem, useAISidebar } from '@components/AI/AISidebarContext';
import type { AIAtomicResourceMessageContext } from '@chunks/AI/types';
import { ResourceGlyph } from '@components/ResourceGlyph';
import { Spinner } from '@components/Spinner';
import { Button } from '@tomic/ui/components/Button';
import { Row } from '@tomic/ui/components/Row';
import { useEffect, useState } from 'react';
import { styled } from 'styled-components';

interface AppBuildingProps {
  app: string;
  drive: string;
  /** Nobody is working on it any more. */
  stopped: boolean;
  onOpenAnyway: () => void;
}

/** What an app shows until its code has run without breaking. */
export function AppBuilding({
  app,
  drive,
  stopped,
  onOpenAnyway,
}: AppBuildingProps): React.JSX.Element {
  const store = useStore();
  const resource = useResource(app);
  const [title] = useTitle(resource);
  const canWrite = useCanWrite(resource);
  const { askAI } = useAISidebar();
  const [hasCode, setHasCode] = useState(false);

  useEffect(() => {
    if (!stopped) return;
    let live = true;

    void describeApp(store, drive, app)
      .then(({ source }) => live && setHasCode(!!source))
      .catch(() => undefined);

    return () => {
      live = false;
    };
  }, [store, app, drive, stopped]);

  const finish = () =>
    askAI({
      // The first message of the chat, so in words the person could have typed.
      prompt: /* @wc-ignore */ `The app "${title}" is not finished. Read what is there, then finish it with update_app.`,
      context: [
        newContextItem<AIAtomicResourceMessageContext>({
          type: 'atomic-resource',
          subject: app,
        }),
      ],
    });

  return (
    <Screen role='status'>
      <Glyph>
        <ResourceGlyph resource={resource} />
      </Glyph>
      <Title>{title}</Title>
      {stopped ? (
        <>
          <Text>
            Building this app seems to have stopped before it was done.
          </Text>
          <Row gap='0.5rem' wrapItems justify='center'>
            {canWrite && (
              <Button onClick={finish}>Ask the assistant to finish it</Button>
            )}
            {hasCode && (
              <Button subtle onClick={onOpenAnyway}>
                Open it anyway
              </Button>
            )}
          </Row>
        </>
      ) : (
        <>
          <Spinner size='2.5rem' />
          <Text>
            This app is still being built. It opens here once it works.
          </Text>
        </>
      )}
    </Screen>
  );
}

const Screen = styled.div`
  flex: 1;
  height: 100%;
  min-height: 16rem;
  box-sizing: border-box;
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  gap: 1rem;
  padding: ${p => p.theme.size(4)};
  text-align: center;
`;

const Glyph = styled.span`
  font-size: 3.5rem;
  line-height: 1;
  color: ${p => p.theme.colors.textLight};
`;

const Title = styled.h2`
  margin: 0;
  overflow-wrap: anywhere;
`;

const Text = styled.p`
  margin: 0;
  max-width: 28rem;
  text-wrap: balance;
  color: ${p => p.theme.colors.textLight};
`;
