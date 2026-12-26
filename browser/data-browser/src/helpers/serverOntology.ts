import { nodeId } from '@tomic/lib';

/**
 * Property URLs of the `Server` class, served by a node's `/server` endpoint.
 *
 * Handwritten rather than generated: these describe the *node* rather than
 * anything in a drive, so they are read from a plain `fetch` of a possibly
 * foreign server (see `fetchManagedInfo`) instead of through a store with a
 * generated ontology. Keep in sync with `lib/src/urls.rs` and
 * `lib/defaults/default_store.json`.
 */
export const serverProps = {
  nodeId: 'https://atomicdata.dev/properties/server/nodeId',
  version: 'https://atomicdata.dev/properties/server/version',
  managed: 'https://atomicdata.dev/properties/server/managed',
  portalUrl: 'https://atomicdata.dev/properties/server/portalUrl',
  peers: 'https://atomicdata.dev/properties/server/peers',
  /** `open` | `owner`. Absent on a node older than host mode — read as `open`. */
  hostMode: 'https://atomicdata.dev/properties/server/hostMode',
  acceptsNewDrives: 'https://atomicdata.dev/properties/server/acceptsNewDrives',
  ownerSet: 'https://atomicdata.dev/properties/server/ownerSet',
  /** A gateway's `/mcp` that serves this node under another origin. */
  mcpUrl: 'https://atomicdata.dev/properties/server/mcpUrl',
  /**
   * The computer's name (`--device-name`, else its hostname). Only a server
   * without a domain of its own reports it, unless its operator set one.
   */
  name: 'https://atomicdata.dev/properties/name',
} as const;

/** Property URLs of a nested `Peer` — a device the server syncs with. */
export const peerProps = {
  nodeId: 'https://atomicdata.dev/properties/peer/nodeId',
  deviceName: 'https://atomicdata.dev/properties/peer/deviceName',
  live: 'https://atomicdata.dev/properties/peer/live',
  /** Unix millis of the last successful sync. Absent if it has never synced. */
  lastSeen: 'https://atomicdata.dev/properties/peer/lastSeen',
  /** Resources moved by the LAST sync — not a lifetime total. */
  lastSent: 'https://atomicdata.dev/properties/peer/lastSent',
  lastReceived: 'https://atomicdata.dev/properties/peer/lastReceived',
} as const;

export const NODE_DID_PREFIX = 'did:ad:node:';

/** True for a well-formed `atomic:node:<64 hex>` / `did:ad:node:<64 hex>`. */
export function isValidNodeDid(value: unknown): value is string {
  return typeof value === 'string' && nodeDidToRaw(value) !== undefined;
}

/** The hex part, the same for both spellings of a node. */
export function nodeDidToRaw(nodeDid: string): string | undefined {
  const raw = nodeId(nodeDid)?.split(':')[0];

  return raw && /^[0-9a-f]{64}$/i.test(raw) ? raw.toLowerCase() : undefined;
}
