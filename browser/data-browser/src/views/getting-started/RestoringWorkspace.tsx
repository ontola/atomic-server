import { useEffect, useState, type JSX } from 'react';
import { styled } from 'styled-components';
import { Button } from '@tomic/ui/components/Button';
import { Row } from '@tomic/ui/components/Row';
import { ProgressBar } from '../../components/ProgressBar';
import { Landing, Mark, MarkLoading, Subtitle, Title } from './chrome';

/** When a restore starts to look stuck, and other ways in are worth offering. */
export const OTHER_ROUTES_AFTER_MS = 20_000;

/**
 * How far a restore from Cloud Vault is. `progress` is the downloaded part,
 * 0 to 1; at 1 the documents are being put back, which has no progress.
 */
export function RestoreProgress({
  progress,
}: {
  progress: number;
}): JSX.Element {
  const downloading = progress < 1;
  const percent = Math.floor(progress * 100);

  return (
    <Progress>
      <Subtitle role='status'>
        {downloading
          ? 'Downloading your backup…'
          : 'Putting back your documents…'}
      </Subtitle>
      {downloading && (
        <Row center gap='0.75rem'>
          <ProgressBar value={percent} />
          <Percent>{percent}%</Percent>
        </Row>
      )}
    </Progress>
  );
}

/**
 * Sign-in while Cloud Vault brings the workspace back. There is no deadline: a
 * download that stalls fails by itself, and a slow restore is still the way
 * in. After a while the other ways in are offered too, next to it.
 */
export function RestoringWorkspace({
  progress,
  onOtherRoutes,
}: {
  /** Null until there is a backup and its download started. */
  progress: number | null;
  /** Absent while there is no drive to offer other ways into. */
  onOtherRoutes?: () => void;
}): JSX.Element {
  const [slow, setSlow] = useState(false);

  useEffect(() => {
    const timer = setTimeout(() => setSlow(true), OTHER_ROUTES_AFTER_MS);

    return () => clearTimeout(timer);
  }, []);

  if (progress === null && !(slow && onOtherRoutes)) {
    return (
      <MarkLoading caption='Checking whether your account has a backup to restore…' />
    );
  }

  return (
    <Landing data-testid='restoring-workspace'>
      <Mark size='min(8rem, 36vw)' />
      <Title>Restoring your workspace</Title>
      {progress === null ? (
        <Subtitle role='status'>
          Checking whether your account has a backup to restore…
        </Subtitle>
      ) : (
        <RestoreProgress progress={progress} />
      )}
      {slow && onOtherRoutes && (
        <>
          <Subtitle>
            A large workspace can take a few minutes. It opens by itself when it
            is ready.
          </Subtitle>
          <Button subtle type='button' onClick={onOtherRoutes}>
            Use another device or server
          </Button>
        </>
      )}
    </Landing>
  );
}

const Progress = styled.div`
  display: flex;
  flex-direction: column;
  gap: 0.6rem;
  width: 100%;
`;

const Percent = styled.span`
  min-width: 2.5rem;
  text-align: end;
  color: ${p => p.theme.colors.textLight};
  font-size: 0.85rem;
  font-variant-numeric: tabular-nums;
`;
