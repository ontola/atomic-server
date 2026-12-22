import { Button } from '@tomic/ui/components/Button';
import type { InstallationStatus } from '@tomic/react';
import { FaPause, FaPlay } from 'react-icons/fa6';

interface StatusButtonProps {
  status: InstallationStatus;
  /** A status change is on its way to the server. */
  saving: boolean;
  onChange: (next: InstallationStatus) => void;
}

/**
 * Pause, Resume or Install. While a change is saving it says so instead:
 * the status is already set locally, but the server has not confirmed it
 * yet, and a reload in that window shows the old status until the save is
 * replayed.
 */
export function StatusButton({ status, saving, onChange }: StatusButtonProps) {
  if (saving) {
    return (
      <Button subtle disabled aria-live='polite'>
        <span>Saving…</span>
      </Button>
    );
  }

  if (status === 'active') {
    return (
      <Button subtle onClick={() => onChange('paused')}>
        <FaPause />
        <span>Pause</span>
      </Button>
    );
  }

  if (status === 'paused' || status === 'draft') {
    return (
      <Button onClick={() => onChange('active')}>
        <FaPlay />
        <span>{status === 'draft' ? 'Install' : 'Resume'}</span>
      </Button>
    );
  }

  return null;
}
