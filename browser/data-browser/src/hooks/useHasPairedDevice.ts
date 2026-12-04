import { useEffect, useState } from 'react';
import type { Store } from '@tomic/lib';
import { useStore } from '@tomic/react';
import { PEER_LINK_CHANGED, savedPeerLinks } from '../helpers/browserPeerSync';
import { readKnownPeers } from '../helpers/knownPeers';

function hasPairedDevice(store: Store, drive: string | undefined): boolean {
  return (
    !!drive &&
    (savedPeerLinks(store).some(link => link.drive === drive) ||
      readKnownPeers().length > 0)
  );
}

/**
 * Whether this drive is linked to another device: a saved browser peer link
 * for it (WebRTC), or a paired node (Iroh). Cheap and synchronous, from what
 * this browser stored when the person linked. It says a link was made, not
 * that the other device is online right now.
 */
export function useHasPairedDevice(drive: string | undefined): boolean {
  const store = useStore();
  const [linked, setLinked] = useState(() => hasPairedDevice(store, drive));

  useEffect(() => {
    const update = () => setLinked(hasPairedDevice(store, drive));

    update();
    window.addEventListener(PEER_LINK_CHANGED, update);
    window.addEventListener('storage', update);

    return () => {
      window.removeEventListener(PEER_LINK_CHANGED, update);
      window.removeEventListener('storage', update);
    };
  }, [store, drive]);

  return linked;
}
