import { Button } from '@tomic/ui/components/Button';
import { useState } from 'react';
import { LuRefreshCw, LuTriangleAlert, LuX } from 'react-icons/lu';
import { styled } from 'styled-components';
import {
  ForgetDrivesDialog,
  type ForgettableDrive,
} from './ForgetDrivesDialog';

export type DriveLoadIssue = {
  key: string;
  summary: string;
  reason: string;
  /** The drives in it that can be taken off the person's list. */
  removable?: ForgettableDrive[];
};

/** Non-blocking, so successful drives stay usable during a retry. */
export function DriveLoadNotice({
  issues,
  retry,
  busy,
  compact = false,
}: {
  issues: DriveLoadIssue[];
  retry: () => void;
  busy: boolean;
  compact?: boolean;
}) {
  const [removing, setRemoving] = useState<ForgettableDrive[]>();
  if (!issues.length) return null;

  const describe = ({ key, summary, reason, removable }: DriveLoadIssue) => (
    <div key={key}>
      <strong>{summary}</strong>
      <div>{reason}</div>
      {removable && !compact && (
        <Remove ghost onClick={() => setRemoving(removable)}>
          <LuX aria-hidden /> Remove from my list
        </Remove>
      )}
    </div>
  );

  return (
    <Notice $compact={compact} data-testid='drive-load-notice'>
      <LuTriangleAlert aria-hidden />
      <Messages role='status'>
        {describe(issues[0])}
        {issues.length > 1 && (
          <details>
            <summary>More loading issues ({issues.length - 1})</summary>
            {issues.slice(1).map(describe)}
          </details>
        )}
      </Messages>
      <Button subtle type='button' onClick={retry} disabled={busy}>
        <LuRefreshCw aria-hidden /> Retry
      </Button>
      {removing && (
        <ForgetDrivesDialog
          drives={removing}
          onClose={() => setRemoving(undefined)}
        />
      )}
    </Notice>
  );
}

const Notice = styled.div<{ $compact: boolean }>`
  display: grid;
  grid-template-columns: auto minmax(0, 1fr) ${p => (p.$compact ? '' : 'auto')};
  align-items: start;
  gap: 0.5rem 0.65rem;
  padding: ${p => (p.$compact ? '0.5rem' : '0.85rem 1rem')};
  font-size: 0.875rem;
  line-height: 1.45;
  color: ${p => p.theme.colors.textLight};
  background: color-mix(
    in srgb,
    ${p => p.theme.colors.warning} 7%,
    ${p => p.theme.colors.bg}
  );
  border: 1px solid
    color-mix(
      in srgb,
      ${p => p.theme.colors.warning} 45%,
      ${p => p.theme.colors.bg1}
    );
  border-radius: ${p => p.theme.radius};

  > svg {
    margin-top: 0.1rem;
    color: ${p => p.theme.colors.text};
    font-size: 1.05rem;
  }
  > button {
    align-self: center;
    justify-self: start;
    font-size: inherit;
    grid-column: ${p => (p.$compact ? '2' : 'auto')};
    @media (max-width: 32rem) {
      grid-column: 2;
    }
  }
`;

const Remove = styled(Button)`
  // Line the label's icon up with the text above it.
  margin-inline-start: -0.5rem;
  font-size: inherit;
  color: ${p => p.theme.colors.text};
`;

const Messages = styled.div`
  overflow-wrap: anywhere;
  strong {
    color: ${p => p.theme.colors.text};
  }
  summary {
    margin-top: 0.25rem;
    color: ${p => p.theme.colors.main};
    cursor: pointer;
  }
  details > div {
    margin-top: 0.5rem;
  }
`;
