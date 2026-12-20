import { MarkLoading } from './chrome';

export function WorkspaceLoading({
  stage,
}: {
  stage: 'identity' | 'local' | 'backup' | 'discovery' | 'setup' | 'fetch';
}) {
  return (
    <MarkLoading
      caption={
        stage === 'setup'
          ? 'Setting up your workspace on this device…'
          : stage === 'identity'
            ? 'Your secret was accepted. Preparing this device…'
            : stage === 'local'
              ? 'Checking for your workspace on this device…'
              : stage === 'backup'
                ? 'Checking whether your account has a backup to restore…'
                : stage === 'discovery'
                  ? 'Looking for a device that has your workspace…'
                  : 'Fetching your workspace to this device…'
      }
    />
  );
}
