import { useState } from 'react';
import { Button } from '@tomic/ui/components/Button';
import { Card } from '@tomic/ui/components/Card';
import { Column } from '@tomic/ui/components/Row';

/** An unattended run that waits, because the code is not what was approved. */
export function CodeChanged({
  onApprove,
}: {
  /** Turns the schedule or trigger on again with the same settings. */
  onApprove: () => Promise<void>;
}): React.JSX.Element {
  const [busy, setBusy] = useState(false);

  const approve = () => {
    setBusy(true);
    void onApprove().finally(() => setBusy(false));
  };

  return (
    <Card role='alert'>
      <Column gap='0.5rem' align='flex-start'>
        <p>
          The code changed after this was turned on, so it no longer runs by
          itself. Check the code first, then approve it.
        </p>
        <Button disabled={busy} onClick={approve}>
          Approve current code
        </Button>
      </Column>
    </Card>
  );
}
