import { useState, type JSX } from 'react';
import { useStore } from '@tomic/react';
import { styled } from 'styled-components';
import { Button } from '@tomic/ui/components/Button';
import { Card } from '@tomic/ui/components/Card';
import { ErrorBlock } from '@tomic/resource-ui/components/ErrorLook';
import { Column, Row } from '@tomic/ui/components/Row';
import { AIIcon } from '@tomic/resource-ui/components/AI/AIIcon';
import { useAISettings } from '../../components/AI/AISettingsContext';
import { useAISidebar } from '../../components/AI/AISidebarContext';
import { starterTemplates } from '../../chunks/Templates/catalog';
import {
  planTemplate,
  type TemplateDefinition,
} from '../../chunks/Templates/model';
import {
  creationAssistantAsk,
  SET_UP_DRIVE_PROMPT,
} from '../../routes/NewResource/creationAssistant';
import { QuickCreateCards, SectionTitle } from './DriveHome';

/**
 * What an empty drive offers instead of a blank page: create something, fill
 * the drive with a starter (its parts are made right here, no preview), or
 * ask the assistant. The drive page hides this once the drive has content.
 */
export function EmptyDriveStart({
  drive,
  onActive,
}: {
  drive: string;
  /** True from the moment a starter is chosen until it is in; the page keeps
   *  this block up meanwhile, though the drive already has a first resource. */
  onActive: (active: boolean) => void;
}): JSX.Element {
  const store = useStore();
  const { enableAI } = useAISettings();
  const { askAI } = useAISidebar();
  const [busy, setBusy] = useState<string>();
  const [error, setError] = useState<Error>();

  async function fill(template: TemplateDefinition) {
    if (busy) return;
    setBusy(template.id);
    setError(undefined);
    onActive(true);

    try {
      const { instantiateTemplate } =
        await import('../../chunks/Templates/instantiate');
      await instantiateTemplate(store, planTemplate(template), {
        parent: drive,
        drive,
      });
      onActive(false);
    } catch (e) {
      setError(e instanceof Error ? e : new Error(String(e)));
    } finally {
      setBusy(undefined);
    }
  }

  return (
    <Column gap='1.5rem' aria-label='Start this drive'>
      <section>
        <SectionTitle>Start with</SectionTitle>
        <QuickCreateCards parent={drive} />
      </section>
      <section>
        <SectionTitle>Or fill this drive with a starter</SectionTitle>
        {error && <ErrorBlock error={error} />}
        <Column gap='0.5rem'>
          {starterTemplates().map(template => (
            <Card key={template.id}>
              <Starter>
                <StarterText>
                  <strong>
                    {template.icon} {template.title}
                  </strong>
                  <span>{template.description}</span>
                </StarterText>
                <Button
                  subtle
                  disabled={!!busy}
                  onClick={() => void fill(template)}
                >
                  {busy === template.id ? 'Adding…' : 'Use this starter'}
                </Button>
              </Starter>
            </Card>
          ))}
        </Column>
      </section>
      {enableAI && (
        <section>
          <SectionTitle>Or describe what you need</SectionTitle>
          <Row>
            <Button
              subtle
              onClick={() =>
                askAI(creationAssistantAsk(SET_UP_DRIVE_PROMPT, drive))
              }
            >
              <AIIcon /> <span>Ask AI</span>
            </Button>
          </Row>
        </section>
      )}
    </Column>
  );
}

/** Text beside the button, so all starters fit on one screen; under each
 *  other where there is no room for that. */
const Starter = styled.div`
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 0.75rem 1rem;
`;

const StarterText = styled.div`
  display: flex;
  flex-direction: column;
  flex: 1 1 16rem;
  min-width: 0;
`;
