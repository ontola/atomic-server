import { useEffect, useState } from 'react';
import { signRequest, useStore } from '@tomic/react';
import { Button } from '@tomic/ui/components/Button';
import { Column, Row } from '@tomic/ui/components/Row';
import { Card } from '@tomic/ui/components/Card';
import { CodeChanged } from './CodeChanged';
import { requirePluginContacts } from './runScript';
import { fetchPlugin, otherError, pluginUrl } from './pluginRequest';

interface TriggerInfo {
  queuedEvents: number;
  query: { filters: Array<{ property: string; value: string | null }> };
  onEnter: boolean;
  onLeave: boolean;
  autoApply: unknown | null;
  pendingVerdict: string | null;
  lastError: string | null;
  /** Identifies the code the plugin has now. */
  codeHash: string;
  /** That is not the code that was approved, so runs wait. */
  codeChanged: boolean;
  /** `pendingVerdict` is a run that waits for an integration action. */
  waitsForAction: boolean;
}

export function PluginTrigger({
  plugin,
  drive,
  onReview,
}: {
  plugin: string;
  drive: string;
  onReview: (verdict: string) => void;
}): React.JSX.Element | null {
  const store = useStore();
  const [trigger, setTrigger] = useState<TriggerInfo | null>();
  const [error, setError] = useState<string>();
  const [busy, setBusy] = useState(false);
  const endpoint = `${store.getServerUrl()}/plugin-trigger`;
  useEffect(() => {
    let active = true;

    const load = async () => {
      const url = pluginUrl(endpoint, drive, plugin);
      const response = await fetch(url, {
        headers: await signRequest(url, store.getAgent()!, {}),
      });
      if (!response.ok) throw new Error(await response.text());
      const result = await response.json();
      if (active) setTrigger(result);
    };

    const refresh = () =>
      void load().catch(e => {
        if (active) setError(String(e));
      });
    refresh();
    const timer = setInterval(refresh, 2000);

    return () => {
      active = false;
      clearInterval(timer);
    };
  }, [store, endpoint, drive, plugin]);

  const update = async (enabled: boolean, approveCode?: string) => {
    if (!trigger) return;
    setBusy(true);
    setError(undefined);

    try {
      const contacts =
        enabled || approveCode
          ? await requirePluginContacts(store, { plugin, drive })
          : undefined;
      const payload = JSON.stringify({
        drive,
        plugin,
        filters: trigger.query.filters.map(f => ({
          property: f.property,
          value: f.value,
        })),
        onEnter: trigger.onEnter,
        onLeave: trigger.onLeave,
        autoApply: enabled,
        approveCode,
        contacts,
      });
      const response = await fetchPlugin(store.getAgent()!, endpoint, {
        method: 'POST',
        body: payload,
      });
      if (!response.ok) throw new Error(await response.text());
      setTrigger(await response.json());
    } catch (e) {
      setError(String(e));
    } finally {
      setBusy(false);
    }
  };

  if (!trigger) return error ? <Card role='alert'>{error}</Card> : null;

  const failure = error || otherError(trigger);

  return (
    <Column gap='0.5rem'>
      <h2>Automation</h2>
      {trigger.queuedEvents > 0 && (
        <p>
          {trigger.queuedEvents} events queued. They remain saved while waiting
          for review.
        </p>
      )}
      <p>
        {trigger.autoApply
          ? 'Runs automatically when matching records are added.'
          : 'Test a sample and review its changes, then enable automatic execution. Until then, the next event waits for review.'}
      </p>
      <Row gap='0.5rem'>
        {trigger.pendingVerdict && (
          <Button subtle onClick={() => onReview(trigger.pendingVerdict!)}>
            Review pending event
          </Button>
        )}
        <Button disabled={busy} onClick={() => update(!trigger.autoApply)}>
          {trigger.autoApply ? 'Require review' : 'Enable automatic execution'}
        </Button>
      </Row>
      {trigger.codeChanged && (
        <CodeChanged
          codeHash={trigger.codeHash}
          onApprove={hash => update(!!trigger.autoApply, hash)}
        >
          {trigger.waitsForAction && (
            <p>
              A run with the earlier code is waiting for an integration action.
              It cannot continue with the new code. First abandon that run in
              the action history of the integration.
            </p>
          )}
        </CodeChanged>
      )}
      {failure && <Card role='alert'>{failure}</Card>}
    </Column>
  );
}
