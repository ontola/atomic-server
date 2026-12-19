import { Button } from '@tomic/ui/components/Button';
import { useAISidebar } from '@components/AI/AISidebarContext';
import { newAutomationAssistantAsk } from './automationAssistant';

export function NewAutomation({
  drive,
  connections,
  workspace,
  onStart,
  subtle,
}: {
  drive: string;
  connections: string[];
  workspace?: string;
  subtle?: boolean;
  onStart?: () => void;
}) {
  const { askAI } = useAISidebar();

  return (
    <Button
      subtle={subtle}
      onClick={() => {
        onStart?.();
        askAI(newAutomationAssistantAsk(drive, connections, workspace));
      }}
    >
      New automation
    </Button>
  );
}
