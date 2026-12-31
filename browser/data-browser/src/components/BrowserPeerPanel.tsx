import { useEffect, useState } from 'react';
import {
  peerLinkStatus,
  PEER_LINK_CHANGED,
  type PeerLinkStatus,
} from '../helpers/browserPeerSync';
import { HostingHint } from './HostingHint';

/** The drive's WebRTC link status, kept current as peers come and go. */
export function usePeerLinkStatus(drive?: string): PeerLinkStatus | undefined {
  const [status, setStatus] = useState<PeerLinkStatus>();
  useEffect(() => {
    const update = () => setStatus(drive ? peerLinkStatus(drive) : undefined);
    update();
    window.addEventListener(PEER_LINK_CHANGED, update);

    return () => window.removeEventListener(PEER_LINK_CHANGED, update);
  }, [drive]);

  return status;
}

/** Link status while no device is connected; a connected one is its own device card. */
export function BrowserPeerPanel({ drive }: { drive?: string }) {
  const status = usePeerLinkStatus(drive);
  if (
    !status ||
    status.connected ||
    status.text === /* @wc-ignore */ 'Not connected' ||
    status.text === /* @wc-ignore */ 'Disconnected'
  )
    return null;

  if (status.text === /* @wc-ignore */ 'Too many peer sessions')
    return <HostingHint reason='peer-limit' drive={drive} />;

  return <small role='status'>Direct sync · {status.text}</small>;
}
