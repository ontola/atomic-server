import {
  Dialog,
  DialogActions,
  DialogContent,
  DialogTitle,
  useDialog,
} from '@tomic/resource-ui/components/Dialog/index';
import React, { useEffect, useState } from 'react';
import { useAISettings } from '@components/AI/AISettingsContext';
import { AIProvider } from '@components/AI/aiContstants';
import { Button } from '@tomic/ui/components/Button';
import { useLocalStorage } from '@tomic/resource-ui/hooks/useLocalStorage';
import { hasManagedApi } from '@helpers/managed/api';
import { ProviderPicker } from './ProviderPicker';

/** Set when OpenRouter sends someone back after linking their account. */
const OPEN_SETUP_KEY = 'atomic.ai.openSetup';

/** A new request resets dismissal. */
export function AISetupPanel({
  requestId = 0,
  onDismiss,
}: {
  requestId?: number;
  onDismiss?: () => void;
}) {
  // Never interrupt a SaaS chat with onboarding, including while its account
  // status is loading. Advanced provider setup remains explicitly reachable.
  if (requestId === 0 && hasManagedApi()) return null;

  return (
    <AISetupPanelSession
      key={requestId}
      requested={requestId > 0}
      onDismiss={onDismiss}
    />
  );
}

const AISetupPanelSession: React.FC<{
  requested: boolean;
  onDismiss?: () => void;
}> = ({ requested, onDismiss }) => {
  const {
    hostedAI,
    enableIncludedAI,
    defaultChatModel,
    configuredProviders,
    isProviderAvailable,
  } = useAISettings();
  const [setupComplete, setSetupComplete] = useLocalStorage(
    'atomic.ai.setupComplete',
    false,
  );
  // Someone who chose a provider in the settings has nothing left to set up.
  // Decided once: a choice made in this dialog must not close it.
  const [closed, setClosed] = useState(
    () =>
      !requested &&
      configuredProviders.length > 0 &&
      sessionStorage.getItem(OPEN_SETUP_KEY) !== 'true',
  );
  const [picked, setPicked] = useState<AIProvider>();
  const [error, setError] = useState<string>();
  const [enabling, setEnabling] = useState(false);

  if (setupComplete || closed) {
    return null;
  }

  const { provider } = defaultChatModel;
  const hosted = provider === AIProvider.Hosted;
  const ready =
    isProviderAvailable(provider) &&
    // Not while the shown choice still misses its key.
    (!picked || configuredProviders.includes(picked)) &&
    (!hosted || Boolean(hostedAI?.remaining_micros));

  const startChatting = async () => {
    if (hosted && !hostedAI?.consent) {
      setEnabling(true);
      setError(undefined);

      const failure = await enableIncludedAI().then(
        () => undefined,
        (e: unknown) =>
          e instanceof Error ? e.message : 'Could not start. Please try again.',
      );

      setEnabling(false);

      if (failure) {
        setError(failure);

        return;
      }
    }

    setSetupComplete(true);
    sessionStorage.removeItem(OPEN_SETUP_KEY);
  };

  return (
    <SetupDialog
      title='Connect a model to use AI chat'
      actions={
        <Button onClick={startChatting} disabled={!ready || enabling}>
          Start chatting
        </Button>
      }
      onDismiss={() => {
        sessionStorage.removeItem(OPEN_SETUP_KEY);
        setClosed(true);
        onDismiss?.();
      }}
    >
      <ProviderPicker onPick={setPicked} />
      {error && <p role='alert'>{error}</p>}
    </SetupDialog>
  );
};

/** Use the app-wide portal, backdrop, focus management and dismissal rules. */
function SetupDialog({
  children,
  title,
  actions,
  onDismiss,
}: React.PropsWithChildren<{
  title: string;
  actions: React.ReactNode;
  onDismiss: () => void;
}>) {
  const [dialogProps, showDialog] = useDialog({ onCancel: onDismiss });
  useEffect(() => {
    showDialog();
  }, [showDialog]);

  return (
    <Dialog {...dialogProps} width='36rem'>
      <DialogTitle>
        <h1>{title}</h1>
      </DialogTitle>
      <DialogContent>{children}</DialogContent>
      <DialogActions>{actions}</DialogActions>
    </Dialog>
  );
}
