import { useState } from 'react';
import { agentSubject, type Agent } from '@tomic/react';
import { Button } from '@tomic/ui/components/Button';
import { Column, Row } from '@tomic/ui/components/Row';
import { useLocalStorage } from '../hooks/useLocalStorage';
import { UnlockBackupForm } from './UnlockBackupForm';
import {
  OtherAgentSecretError,
  agentFromOwnSecret,
} from '../helpers/verifyAgentSecret';

/**
 * Lets someone test that the secret they saved still opens this account. The
 * secret is compared here and dropped: it is not stored or sent, and the
 * session stays as it is. Only the date of a check that passed is kept.
 */
export function RecoveryCheck({ agent }: { agent: Agent }) {
  const [checkedAt, setCheckedAt] = useLocalStorage<number>(
    `atomic.recovery-check:${agent.subject}`,
    0,
  );
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();

  function toggle(next: boolean) {
    setError(undefined);
    setOpen(next);
  }

  async function check(secret: string) {
    setBusy(true);
    setError(undefined);

    try {
      // The key rather than the subject, which can be a pre-DID URL.
      await agentFromOwnSecret(
        secret,
        agentSubject(await agent.getPublicKey()),
      );
      setCheckedAt(Date.now());
      setOpen(false);
    } catch (e) {
      setError(
        e instanceof OtherAgentSecretError
          ? 'That secret belongs to a different account than the one signed in here.'
          : 'That does not look like an agent secret.',
      );
    }

    setBusy(false);
  }

  return (
    <Column gap='0.5rem'>
      <p>
        {checkedAt
          ? `Your saved secret opens this account. Last checked in this browser on ${new Date(checkedAt).toLocaleDateString()}.`
          : 'Check that the secret you saved opens this account. Get it from where you keep it. It is only compared in this browser, not stored or sent.'}
      </p>
      {open && (
        <UnlockBackupForm
          methods={['secret']}
          autoFocus
          busy={busy}
          error={error}
          onUnlock={(_method, input = '') => void check(input)}
        />
      )}
      <Row>
        <Button subtle onClick={() => toggle(!open)} data-test='check-recovery'>
          {open ? 'Cancel' : 'Check recovery'}
        </Button>
      </Row>
    </Column>
  );
}
