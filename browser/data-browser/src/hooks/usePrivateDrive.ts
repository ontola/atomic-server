import { useStore, type Agent } from '@tomic/react';
import { useEffect, useState } from 'react';
import { useSettings } from '../helpers/AppSettings';
import { fetchPrivateDriveSubject } from '../helpers/privateDrive';

/**
 * Resolves the signed-in agent's personal (private) home drive.
 * Uses `initialDrive` optimistically while fetching authoritative value from the server.
 */
export function usePrivateDrive(): {
  privateDrive: string | undefined;
  loading: boolean;
} {
  const store = useStore();
  const { agent } = useSettings();
  // Kept with its agent: right after a switch, the previous account's drive
  // must not be read or written as if it were this one's.
  const [resolved, setResolved] = useState<{ agent: Agent; drive?: string }>();

  useEffect(() => {
    if (!agent) return;

    let cancelled = false;

    void fetchPrivateDriveSubject(store, agent).then(drive => {
      if (!cancelled) setResolved({ agent, drive });
    });

    return () => {
      cancelled = true;
    };
  }, [store, agent]);

  if (agent && resolved?.agent === agent) {
    return { privateDrive: resolved.drive, loading: false };
  }

  return { privateDrive: agent?.initialDrive, loading: !!agent };
}
