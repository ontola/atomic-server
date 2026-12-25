// @wc-ignore-file
// Device-directory client: the browser/app side of zero-scan pairing.
//
// The control plane keeps a per-account list of the user's own devices
// (`GET /api/devices`, `PUT/DELETE /api/devices/{device_id}`) so a fresh
// sign-in can discover where to sync from without a QR scan. The records are
// routing hints only — a wrong node id dials a stranger that fails same-agent
// AUTH and receives nothing — so this must never gate anything.
//
// FOSS guardrail: this client runs in the browser under the user's managed
// session (like the rest of helpers/managed/*); the open-core server never
// phones home. Without a session every function here is a no-op.
//
// Canonical design: planning/device-pairing.md (§ SaaS-assisted pairing).

import { managedFetch } from './api';
import { getManagedAccount } from './session';
import { getLocalServerOrigin, isRunningInTauri } from '../tauri';
import { fetchManagedInfo } from '../managedServer';
import { syncPeer } from '../pairing';
import { isValidNodeDid, nodeDidToRaw } from '../serverOntology';
import { readKnownPeers, writeKnownPeers } from '../knownPeers';
import type { Agent } from '@tomic/lib';
import { sha256 } from '@noble/hashes/sha2.js';
import { bytesToHex, utf8ToBytes } from '@noble/hashes/utils.js';

const DEVICE_ID_KEY = 'atomic-device-id';

export type DeviceRecord = {
  device_id: string;
  name: string;
  platform: string;
  node_id: string;
  relay_hint?: string | null;
  http_origin?: string | null;
  created_at: number;
  last_seen: number;
};

/**
 * Stable per-install identifier. Cloud Vault derives its lane id from it: one
 * install should be one lane, and minting a second identifier would give the
 * same device two lanes that each start at segment 1.
 */
export function getOrCreateDeviceId(): string | null {
  if (typeof localStorage === 'undefined') return null;

  try {
    const existing = localStorage.getItem(DEVICE_ID_KEY);

    if (existing) return existing;

    const fresh = crypto.randomUUID();
    localStorage.setItem(DEVICE_ID_KEY, fresh);

    return fresh;
  } catch {
    return null;
  }
}

function describeThisDevice(): { name: string; platform: string } {
  const ua = typeof navigator !== 'undefined' ? navigator.userAgent : '';

  if (/android/i.test(ua)) {
    return { name: 'Android device', platform: 'android' };
  }

  if (/iphone|ipad/i.test(ua)) {
    return { name: 'iOS device', platform: 'ios' };
  }

  if (/mac/i.test(ua)) {
    return { name: 'Mac', platform: 'macos' };
  }

  if (/windows/i.test(ua)) {
    return { name: 'Windows PC', platform: 'windows' };
  }

  return { name: 'Computer', platform: 'linux' };
}

/**
 * The Iroh node identity of THIS device's embedded server. Only meaningful in
 * the Tauri app (desktop/Android), where the app is the node — a plain web tab
 * has no node of its own (`/server` there names the connected server, not this
 * device).
 */
async function fetchOwnNodeDid(): Promise<string | null> {
  if (!isRunningInTauri()) return null;

  // Absolute origin: a bare path resolves against `tauri.localhost` (the
  // bundled assets), not the embedded server that owns the node identity.
  const { nodeId } = await fetchManagedInfo(getLocalServerOrigin());

  return isValidNodeDid(nodeId) ? nodeId : null;
}

/** The embedded server answers only once its node has started, which can take
 * longer than the account does. */
async function waitForOwnNodeDid(): Promise<string | null> {
  for (let attempt = 0; attempt < NODE_START_SECONDS; attempt++) {
    const nodeDid = await fetchOwnNodeDid();

    if (nodeDid || !isRunningInTauri()) return nodeDid;

    await new Promise(resolve => setTimeout(resolve, 1000));
  }

  return null;
}

/**
 * The key of this device's directory record, a UUID made from the account and
 * the node id. Not `atomic-device-id`: that comes along when someone copies
 * their profile to a new computer, and the two would share one record. With
 * the account in it, two accounts on one computer have a record each.
 */
function directoryId(accountKey: string, nodeDid: string): string {
  const hex = bytesToHex(
    sha256(utf8ToBytes(`${accountKey}\n${nodeDidToRaw(nodeDid)}`)),
  );

  // Version 8 (custom), variant 10.
  return [
    hex.slice(0, 8),
    hex.slice(8, 12),
    `8${hex.slice(13, 16)}`,
    `8${hex.slice(17, 20)}`,
    hex.slice(20, 32),
  ].join('-');
}

/** Register/refresh this device in the account's directory. */
async function upsertOwnDeviceRecord(
  recordId: string,
  nodeDid: string,
): Promise<void> {
  await managedFetch(`/devices/${recordId}`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ ...describeThisDevice(), node_id: nodeDid }),
  });
}

/**
 * Merge the account's other devices into the local `KnownPeer` list (the same
 * localStorage records the QR pairing flow writes — the sync engine can't tell
 * the two flows apart). Existing entries win: never overwrite a label or
 * lastSync the user already has.
 */
async function seedKnownPeersFromDirectory(
  own: { recordId: string; nodeDid: string } | null,
): Promise<string[]> {
  if (typeof localStorage === 'undefined') return [];

  const response = await managedFetch(`/devices`, {});

  if (!response.ok) return [];

  const devices = (await response.json()) as DeviceRecord[];
  const registered = devices.some(d => d.device_id === own?.recordId);
  const peers = readKnownPeers();

  // By hex: a record may spell the same node `did:ad:node:` or `atomic:node:`.
  const known = new Set(peers.map(peer => nodeDidToRaw(peer.nodeId)));
  const otherDevices: string[] = [];
  let added = false;

  for (const device of devices) {
    if (!isValidNodeDid(device.node_id)) continue;

    const raw = nodeDidToRaw(device.node_id);

    if (own && raw === nodeDidToRaw(own.nodeDid)) {
      // Older versions kept this device under `atomic-device-id`.
      if (registered && device.device_id !== own.recordId) {
        await managedFetch(`/devices/${device.device_id}`, {
          method: 'DELETE',
        }).catch(() => undefined);
      }

      continue;
    }

    // Every other device in the account is a candidate to auto-connect to —
    // including ones already in the local list (they may not be connected yet).
    otherDevices.push(device.node_id);

    if (known.has(raw)) continue;

    peers.push({ nodeId: device.node_id, label: device.name });
    known.add(raw);
    added = true;
  }

  if (added) {
    // A failed write is fine: the seed is an optimization.
    writeKnownPeers(peers);
  }

  return otherDevices;
}

/**
 * Dial the account's other devices so a fresh sign-in syncs WITHOUT a manual
 * "Sync now" (the last mile of zero-scan pairing). `automatic`: the node keeps
 * the connection live, but does not pair the device for the drive. Tauri-only:
 * a web tab has no node to dial from. An offline peer just throws; the
 * reconnect loop or the next start tries again.
 */
async function autoConnectPeers(
  nodeIds: string[],
  drive: string | undefined,
  agent: Agent | undefined,
): Promise<void> {
  if (!isRunningInTauri() || !drive || nodeIds.length === 0) return;

  await Promise.allSettled(
    nodeIds.map(nodeId =>
      syncPeer(nodeId, drive, agent, { automatic: true }).catch(
        () => undefined,
      ),
    ),
  );
}

/** Relay and node checks included, a slow start stays well under this. */
const NODE_START_SECONDS = 60;

let syncedThisSession = false;

/**
 * Best-effort, once per app session (per session that actually has a managed
 * account): announce this device to the directory, seed `KnownPeer`s from it,
 * and auto-connect the account's other devices with `drive`. Safe to call
 * repeatedly — no-ops without a session so a later sign-in still gets picked up
 * by the next call.
 */
export async function syncDeviceDirectory(
  drive?: string,
  agent?: Agent,
): Promise<void> {
  if (syncedThisSession) return;

  const account = await getManagedAccount().catch(() => null);

  if (!account || syncedThisSession) return;

  syncedThisSession = true;

  const nodeDid = await waitForOwnNodeDid();
  const own = nodeDid && {
    nodeDid,
    recordId: directoryId(account.email, nodeDid),
  };

  if (own) {
    await upsertOwnDeviceRecord(own.recordId, own.nodeDid).catch(
      () => undefined,
    );
  } else if (isRunningInTauri()) {
    // Not announced and unable to dial: leave it to the next call.
    syncedThisSession = false;

    return;
  }

  const peerNodeIds = await seedKnownPeersFromDirectory(own || null).catch(
    () => [] as string[],
  );
  await autoConnectPeers(peerNodeIds, drive, agent);
}
