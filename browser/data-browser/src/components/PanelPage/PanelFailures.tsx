import { useResources, useStore } from '@tomic/react';
import { Button } from '@tomic/ui/components/Button';
import { plural } from '@tomic/resource-ui/helpers/plural';
import { useState } from 'react';
import { styled } from 'styled-components';
import { useStableSubjects } from '../../hooks/useStableSubjects';

/** The items of a panel that could not be read, to leave out of its list and
 * count in one {@link PanelFailures} line. `drive` is the drive they are in:
 * an item that is not loaded cannot name it, and its server has to be asked. */
export function usePanelFailures(subjects: string[], drive?: string) {
  const store = useStore();
  const resources = useResources(useStableSubjects(subjects));
  const [retrying, setRetrying] = useState<string[]>([]);
  const busy = retrying.length > 0;
  // An item that is read again stays out of the list until all answered.
  const failed = subjects.filter(
    subject => resources.get(subject)?.error || retrying.includes(subject),
  );

  function retry() {
    setRetrying(failed);
    void Promise.allSettled(
      failed.map(subject =>
        store.fetchResourceFromServer(subject, { drive, setLoading: true }),
      ),
    ).then(() => setRetrying([]));
  }

  return {
    failed,
    busy,
    retry,
    // The number is only right once every item answered.
    counted: busy || !subjects.some(subject => resources.get(subject)?.loading),
  };
}

export function PanelFailures({
  failed,
  counted,
  busy,
  retry,
}: ReturnType<typeof usePanelFailures>) {
  if (!failed.length || !counted) return null;

  return (
    <Line role='status'>
      {plural(failed.length, [
        '# item could not be loaded',
        '# items could not be loaded',
      ])}
      <Button type='button' subtle onClick={retry} disabled={busy}>
        Retry
      </Button>
    </Line>
  );
}

const Line = styled.div`
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 0.5rem 0.75rem;
  padding-inline: 0.5rem;
  font-size: 0.875rem;
  color: ${p => p.theme.colors.textLight};
`;
