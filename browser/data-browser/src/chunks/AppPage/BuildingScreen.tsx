import type { ReactNode } from 'react';
import { useCanWrite, useTitle, type Resource } from '@tomic/react';
import { newContextItem, useAISidebar } from '@components/AI/AISidebarContext';
import type { AIAtomicResourceMessageContext } from '@chunks/AI/types';
import { ResourceGlyph } from '@components/ResourceGlyph';
import { Spinner } from '@components/Spinner';
import { Button } from '@tomic/ui/components/Button';
import { Row } from '@tomic/ui/components/Row';
import { styled } from 'styled-components';

interface BuildingScreenProps {
  resource: Resource;
  /** Nobody is working on it any more. */
  stopped: boolean;
  /** What to say while it is being built, or when that stopped. */
  children: ReactNode;
  /** The first message of the chat, so in words the person could have typed. */
  finishPrompt: string;
  /** More to do once it stopped. */
  actions?: ReactNode;
}

/** Shown for an app or website that is still being built. */
export function BuildingScreen({
  resource,
  stopped,
  children,
  finishPrompt,
  actions,
}: BuildingScreenProps): React.JSX.Element {
  const [title] = useTitle(resource);
  const canWrite = useCanWrite(resource);

  return (
    <Screen role='status'>
      <Glyph>
        <ResourceGlyph resource={resource} />
      </Glyph>
      <Title>{title}</Title>
      {!stopped && <Spinner size='2.5rem' />}
      <Text>{children}</Text>
      {stopped && (
        <Row gap='0.5rem' wrapItems justify='center'>
          {canWrite && (
            <AskToFinish subject={resource.subject} prompt={finishPrompt} />
          )}
          {actions}
        </Row>
      )}
    </Screen>
  );
}

/** Asks the assistant to go on with what somebody stopped building. */
export function AskToFinish({
  subject,
  prompt,
}: {
  subject: string;
  prompt: string;
}): React.JSX.Element {
  const { askAI } = useAISidebar();

  return (
    <Button
      onClick={() =>
        askAI({
          prompt,
          context: [
            newContextItem<AIAtomicResourceMessageContext>({
              type: 'atomic-resource',
              subject,
            }),
          ],
        })
      }
    >
      Ask the assistant to finish it
    </Button>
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
