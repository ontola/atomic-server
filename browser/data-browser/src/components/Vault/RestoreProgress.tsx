import type { JSX, ReactNode } from 'react';
import {
  Landing,
  Mark,
  Subtitle,
  Title,
} from '../../views/getting-started/chrome';
import { DatabaseBlockedNotice } from '../DatabaseBlockedNotice';
import { ProgressBar } from '../ProgressBar';

/** How far a restore from Cloud Vault is, on every screen that shows one. */
export function RestoreProgress({
  fraction,
}: {
  /** 0 to 1; null before the download starts. */
  fraction: number | null;
}): JSX.Element {
  const percentage = Math.round((fraction ?? 0) * 100);

  return (
    <>
      <ProgressBar value={percentage} />
      <Subtitle role='status'>
        {/* All downloaded: reading it in has no count of its own. */}
        {fraction !== null && fraction >= 1
          ? 'Putting your documents in place…'
          : `Restoring from Cloud Vault: ${percentage}%`}
      </Subtitle>
      <Subtitle>It opens by itself when it is ready.</Subtitle>
    </>
  );
}

/** The whole screen while signing in brings the workspace back. */
export function RestoringWorkspace({
  fraction,
  children,
}: {
  fraction: number | null;
  children?: ReactNode;
}): JSX.Element {
  return (
    <Landing data-testid='vault-restore-progress'>
      <Mark size='5rem' />
      <Title>Bringing your workspace to this device</Title>
      <RestoreProgress fraction={fraction} />
      <DatabaseBlockedNotice />
      {children}
    </Landing>
  );
}
