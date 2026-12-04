import { useEffect, useState } from 'react';
import {
  parseConnectedPeers,
  peerLinkStatus,
  PEER_LINK_CHANGED,
} from '../helpers/browserPeerSync';
import { HostingHint } from './HostingHint';

/** The drive's WebRTC link status, kept current as peers come and go. */
export function usePeerLinkStatus(drive?: string): string {
  const [status, setStatus] = useState('');
  useEffect(() => {
    const update = () => setStatus(drive ? peerLinkStatus(drive) : '');
    update();
    window.addEventListener(PEER_LINK_CHANGED, update);

    return () => window.removeEventListener(PEER_LINK_CHANGED, update);
  }, [drive]);

  return status;
}

/** Link status while no browser is connected; a connected one is its own device card. */
export function BrowserPeerPanel({ drive }: { drive?: string }) {
  const status = usePeerLinkStatus(drive);
  if (
    !status ||
    parseConnectedPeers(status) ||
    status === /* @wc-ignore */ 'Not connected' ||
    status === /* @wc-ignore */ 'Disconnected'
  )
    return null;

  if (status === /* @wc-ignore */ 'Too many peer sessions')
    return <HostingHint reason='peer-limit' drive={drive} />;

  return (
    <small role='status'>
      <span>Browser sync · {status}</span>
      <HostingHint reason='new-device' drive={drive} />
    </small>
  );
}
