import { useEffect, useState } from 'react';
import { canonicalizeScheme, type Store } from '@tomic/lib';
import { useStore } from '@tomic/react';
import { PEER_LINK_CHANGED, savedPeerLinks } from '../helpers/browserPeerSync';

function hasPairedDevice(store: Store, drive: string | undefined): boolean {
  const wanted = drive && canonicalizeScheme(drive);

  return (
    !!wanted &&
    savedPeerLinks(store).some(l => canonicalizeScheme(l.drive) === wanted)
  );
}

/**
 * Whether this drive is linked to another device: a saved browser peer link
 * for this drive (WebRTC). Paired Iroh nodes are deliberately not counted: the
 * known-peers list records no drives, so a node paired for drive A says
 * nothing about drive B. Cheap and synchronous, from what this browser stored
 * when the person linked. It says a link was made, not that the other device
 * is online right now.
 */
export function useHasPairedDevice(drive: string | undefined): boolean {
  const store = useStore();
  const [linked, setLinked] = useState(() => hasPairedDevice(store, drive));

  useEffect(() => {
    const update = () => setLinked(hasPairedDevice(store, drive));

    update();
    window.addEventListener(PEER_LINK_CHANGED, update);

    return () => {
      window.removeEventListener(PEER_LINK_CHANGED, update);
    };
  }, [store, drive]);

  return linked;
}
