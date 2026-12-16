import { hmac } from '@noble/hashes/hmac.js';
import { sha256 } from '@noble/hashes/sha2.js';
import { bytesToHex, hexToBytes } from './value.js';

export function isTaskActivityKey(value: unknown): value is string {
  return typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
}

export function randomTaskActivityKey(): string {
  return bytesToHex(crypto.getRandomValues(new Uint8Array(32)));
}

// A resource's raw history is not proof of permission to read the task.
// Bind a fresh opaque proof to exactly this authored token and resource.
// No task identifier, label, common tag or key leaves the task.
export function makeTaskActivityMessage(
  key: string,
  subject: string,
  token: string,
): string {
  const proof = hmac(
    sha256,
    hexToBytes(key),
    new TextEncoder().encode(`atomic-task-activity-v1\0${subject}\0${token}`),
  );

  return `${token}.ta1.${bytesToHex(proof)}`;
}

export interface TaskActivityEntry {
  readonly subject: string;
  readonly envelopeSigner: string;
  readonly commitId: string;
  readonly envelopeSignedAt: number;
}
