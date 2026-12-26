// @wc-ignore-file
import { signRequest, type Agent } from '@tomic/lib';
import { getLocalServerOrigin } from '../tauri';

// A large drive takes a while. The node goes on when this gives up.
const DEADLINE_MS = 10 * 60_000;

/**
 * Ask this device's node to merge its copy of `drive` with the one on `host`:
 * what only one of the two has goes to the other. It deletes nothing, and does
 * nothing when it has no copy.
 *
 * Not `syncPeer`: that link sends the host only what the host's own agent may
 * read, which is nothing of a private drive.
 */
export async function mergeDriveCopy(
  drive: string,
  host: string,
  agent: Agent,
): Promise<void> {
  const url = `${getLocalServerOrigin()}/replicate-drive`;
  const headers = await signRequest(url, agent, {
    'Content-Type': 'application/json',
    Accept: 'application/json',
  });
  const response = await fetch(url, {
    method: 'POST',
    headers,
    body: JSON.stringify({ drive, target: host, merge: true }),
    signal: AbortSignal.timeout(DEADLINE_MS),
  });
  if (response.ok) return;

  const reason = await response.text().catch(() => '');
  throw new Error(`HTTP ${response.status} ${reason.slice(0, 300)}`);
}
