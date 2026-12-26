import { useState } from 'react';
import { Button } from '@tomic/ui/components/Button';
import { Card } from '@tomic/ui/components/Card';
import { Column } from '@tomic/ui/components/Row';

/** An unattended run that waits, because the code is not what was approved. */
export function CodeChanged({
  codeHash,
  onApprove,
  children,
}: {
  /** The code the plugin has now. */
  codeHash: string;
  /** Keeps the settings and approves the code this was shown for. */
  onApprove: (codeHash: string) => Promise<void>;
  /** What else has to happen before runs go on. */
  children?: React.ReactNode;
}): React.JSX.Element {
  const [busy, setBusy] = useState(false);
  // The panels refresh by themselves. Code that arrives while this is open is
  // approved only after the person saw that it did.
  const [shown, setShown] = useState(codeHash);

  const approve = () => {
    setBusy(true);
    void onApprove(shown).finally(() => setBusy(false));
  };

  return (
    <Card role='alert'>
      <Column gap='0.5rem' align='flex-start'>
        <p>
          The code changed after this was turned on, so it no longer runs by
          itself. Check the code first, then approve it.
        </p>
        {children}
        {codeHash === shown ? (
          <Button disabled={busy} onClick={approve}>
            Approve current code
          </Button>
        ) : (
          <>
            <p>The code changed again. Check it once more.</p>
            <Button disabled={busy} onClick={() => setShown(codeHash)}>
              I checked the new code
            </Button>
          </>
        )}
      </Column>
    </Card>
  );
}
