import { useEffect, useState } from 'react';
import { useStore } from '@tomic/react';
import { driveIsOnServer } from '../../embed/hostActions';
import { isOnlyOnNode } from '../../helpers/browserPeerSync';
import { isEmbedded } from '../../helpers/embedMode';

/**
 * True for a drive no server hosts: people reach it only through a device
 * that has it open. The app knows this for its own drives, so ask it there.
 */
export function useDriveOnlyOnDevices(
  subject: string,
  isDrive: boolean,
): boolean {
  const store = useStore();
  const [askedApp, setAskedApp] = useState(false);

  useEffect(() => {
    if (!isDrive || !isEmbedded()) return;
    let live = true;
    void driveIsOnServer(subject).then(on => live && setAskedApp(!on));

    return () => {
      live = false;
    };
  }, [subject, isDrive]);

  return (
    isDrive &&
    (askedApp || store.isUnhostedDrive(subject) || isOnlyOnNode(store, subject))
  );
}
