import { sha512 } from '@noble/hashes/sha2.js';
import { decodeB64, encodeB64, encodeB64Url } from './base64.js';
import { sign, getPublicKey, hashes, utils } from '@noble/ed25519';

hashes.sha512 = sha512;

export interface CryptoProvider {
  type: string;
  /**
   * Whether `signBytes` returns the same signature for the same bytes every
   * time. RFC 8032 Ed25519 is deterministic, but that is a property of the
   * *implementation*, not something a caller may assume: WebCrypto is free to
   * randomize the nonce, and WebKit does. Anything that derives an identity
   * from a signature must refuse to run on a provider that says `false` —
   * see `Agent.privateDriveSubject`.
   */
  signsDeterministically: boolean;
  sign(data: string): Promise<string>;
  /** Sign raw bytes (not a UTF-8 string). Needed for the binary genesis
   * certificate, whose signature mints a resource's DID. Works even with a
   * non-extractable SubtleCrypto key — it signs the bytes, it doesn't expose
   * the key. Returns the signature as base64url-no-pad. */
  signBytes(data: Uint8Array): Promise<string>;
  getPublicKey(): Promise<string>;
  /**
   * The key as a non-extractable WebCrypto key that can only sign, to hand to
   * the local database's worker (see `runShell`). Undefined where the key is
   * held elsewhere (a native host) or WebCrypto is missing.
   */
  signingKey?(): Promise<CryptoKey | undefined>;
}

interface DecodedSecret {
  privateKey: string;
  subject: string;
  initialDrive?: string;
}

/**
 * CryptoProvider implemented in javascript.
 * Only use this provider if your environment does not support the SubtleCrypto API.
 */
export class JSCryptoProvider implements CryptoProvider {
  #privateKey: Uint8Array;
  constructor(privateKey: string) {
    this.#privateKey = new Uint8Array(decodeB64(privateKey));
  }

  public get type(): string {
    return 'js';
  }

  /** noble's Ed25519 is RFC 8032 deterministic. */
  public get signsDeterministically(): boolean {
    return true;
  }

  static fromSecret(
    secret: string,
  ): [provider: JSCryptoProvider, subject: string, initialDrive?: string] {
    const { privateKey, subject, initialDrive } = decodeSecret(secret);

    return [new JSCryptoProvider(privateKey), subject, initialDrive];
  }

  async sign(message: string): Promise<string> {
    return this.signBytes(new TextEncoder().encode(message));
  }

  async signBytes(data: Uint8Array): Promise<string> {
    return encodeB64Url(await sign(data, this.#privateKey));
  }

  async signingKey(): Promise<CryptoKey | undefined> {
    if (typeof globalThis.crypto?.subtle?.importKey !== 'function') {
      return undefined;
    }

    return SubtleCryptoProvider.importPrivateKey(this.#privateKey);
  }

  async getPublicKey(): Promise<string> {
    const publickey = await getPublicKey(this.#privateKey);
    const publicBase64 = encodeB64Url(publickey);

    return publicBase64;
  }
}

interface CryptoKeyPair {
  privateKey: CryptoKey;
  publicKey: CryptoKey;
}

/**
 * A CryptoProvider that uses the browser's SubtleCrypto API. This means that the private key can not be extracted from javascript.
 * This makes it more secure against XSS attacks.
 */
export class SubtleCryptoProvider implements CryptoProvider {
  #privateKey: CryptoKey;
  #publicKey: CryptoKey;

  constructor(keyPair: CryptoKeyPair) {
    this.#privateKey = keyPair.privateKey;
    this.#publicKey = keyPair.publicKey;
  }
  public get type(): string {
    return 'subtle';
  }

  /**
   * WebCrypto makes no determinism guarantee, and WKWebView (the Tauri
   * desktop webview) returns a different valid signature on every call.
   */
  public get signsDeterministically(): boolean {
    return false;
  }

  static async createKeysFromSecret(
    secret: string,
  ): Promise<[keyPair: CryptoKeyPair, subject: string, initialDrive?: string]> {
    const { privateKey, subject, initialDrive } = decodeSecret(secret);
    const rawKey = decodeB64(privateKey);
    const privateCryptoKey =
      await SubtleCryptoProvider.importPrivateKey(rawKey);

    const publicKey = (await getPublicKey(rawKey)) as Uint8Array<ArrayBuffer>;

    const publicCryptoKey =
      await SubtleCryptoProvider.importPublicKey(publicKey);

    return [
      { privateKey: privateCryptoKey, publicKey: publicCryptoKey },
      subject,
      initialDrive,
    ];
  }

  static async createKeysFromKeyPair(keyPair: KeyPair): Promise<CryptoKeyPair> {
    const privateKey = decodeB64(keyPair.privateKey);
    const publicKey = decodeB64(keyPair.publicKey);

    return {
      privateKey: await SubtleCryptoProvider.importPrivateKey(privateKey),
      publicKey: await SubtleCryptoProvider.importPublicKey(
        new Uint8Array(publicKey),
      ),
    };
  }

  static async importPrivateKey(
    privateKey: Uint8Array<ArrayBufferLike>,
  ): Promise<CryptoKey> {
    // Not all browsers support importing raw private keys so we convert it to PKCS#8 instead
    // Ed25519 PKCS#8 prefix (16 bytes)
    const prefix = new Uint8Array([
      0x30, 0x2e, 0x02, 0x01, 0x00, 0x30, 0x05, 0x06, 0x03, 0x2b, 0x65, 0x70,
      0x04, 0x22, 0x04, 0x20,
    ]);

    // Combine prefix with the key
    const pkcs8Key = new Uint8Array(prefix.length + privateKey.length);
    pkcs8Key.set(prefix);
    pkcs8Key.set(privateKey, prefix.length);

    return globalThis.crypto.subtle.importKey(
      'pkcs8',
      pkcs8Key,
      { name: 'Ed25519' },
      false,
      ['sign'],
    );
  }

  private static async importPublicKey(
    publicKey: Uint8Array<ArrayBuffer>,
  ): Promise<CryptoKey> {
    return globalThis.crypto.subtle.importKey(
      'raw',
      publicKey,
      { name: 'Ed25519' },
      true,
      ['verify'],
    );
  }

  public async sign(message: string): Promise<string> {
    return this.signBytes(new TextEncoder().encode(message));
  }

  public async signBytes(data: Uint8Array): Promise<string> {
    const signature = await globalThis.crypto.subtle.sign(
      { name: 'Ed25519' },
      this.#privateKey,
      // Copy into a fresh ArrayBuffer-backed view: SubtleCrypto's `BufferSource`
      // rejects a possibly-SharedArrayBuffer-backed `Uint8Array`.
      new Uint8Array(data),
    );

    return encodeB64Url(new Uint8Array(signature));
  }

  public async signingKey(): Promise<CryptoKey> {
    return this.#privateKey;
  }

  public async getPublicKey(): Promise<string> {
    const publicKey = await globalThis.crypto.subtle.exportKey(
      'raw',
      this.#publicKey,
    );
    const publicBase64 = encodeB64Url(new Uint8Array(publicKey));

    return publicBase64;
  }
}

/** Zero-width characters a copy from a web page or chat app can carry. */
const INVISIBLE = new Set(['\u200B', '\u200C', '\u200D', '\u2060', '\uFEFF']);
const QUOTE_PAIRS: [string, string][] = [
  ['"', '"'],
  ["'", "'"],
  ['`', '`'],
  ['\u201C', '\u201D'],
  ['\u2018', '\u2019'],
];

const isBlank = (c: string) => /\s/.test(c) || INVISIBLE.has(c);

const trimPasted = (s: string) => {
  let start = 0;
  let end = s.length;

  while (start < end && isBlank(s[start])) start++;
  while (end > start && isBlank(s[end - 1])) end--;

  return s.slice(start, end);
};

/** A pasted secret without the spaces and quotes around it. Mirrors Rust's `unwrap_pasted_secret`. */
const unwrapPastedSecret = (raw: string): string => {
  let s = trimPasted(raw);

  for (const [open, close] of QUOTE_PAIRS) {
    if (s.length >= 2 && s.startsWith(open) && s.endsWith(close)) {
      s = trimPasted(s.slice(open.length, s.length - close.length));
      break;
    }
  }

  return s;
};

/** The JSON bytes of a pasted secret. Throws when it cannot be base64. */
const secretBytes = (raw: string): Uint8Array => {
  const pasted = unwrapPastedSecret(raw);

  // The decoded JSON itself, as Rust's `Agent::from_secret` accepts it.
  if (pasted.startsWith('{')) {
    return new TextEncoder().encode(pasted);
  }

  const compact = [...pasted].filter(c => !isBlank(c)).join('');

  if (!/^[A-Za-z0-9+/_-]+={0,2}$/.test(compact) || compact.length % 4 === 1) {
    throw new Error('Invalid Secret, not valid base64');
  }

  return decodeB64(compact);
};

/**
 * The canonical spelling of an agent secret as people paste it: what
 * {@link Agent.buildSecret} writes (standard, padded base64 of the JSON).
 *
 * Reads what Rust's `Agent::from_secret` reads: surrounding whitespace and
 * quotes, lines wrapped by a mail or notes app, zero-width characters from a
 * web page or chat app, the URL-safe or standard alphabet with or without
 * padding, and the decoded JSON itself. Store this form, never the raw paste.
 * Throws when the input cannot be a secret; it does not check the JSON.
 */
export const normalizeSecret = (secret: string): string =>
  encodeB64(secretBytes(secret));

export const decodeSecret = (secret: string): DecodedSecret => {
  let parsed: DecodedSecret;

  try {
    parsed = JSON.parse(new TextDecoder().decode(secretBytes(secret)));
  } catch (e) {
    throw new Error('Invalid Secret, not a valid encoded JSON object');
  }

  const { privateKey } = parsed;
  let { subject } = parsed;

  if (!privateKey) {
    throw new Error('Invalid Secret, no private key found');
  }

  if (!subject) {
    throw new Error('Invalid Secret, no subject found');
  }

  // Migrate legacy HTTP agent subjects (https://server/agents/{pubkey}) to did:ad:agent:{pubkey}
  const httpAgentMatch = subject.match(/^https?:\/\/[^/]+\/agents\/(.+)$/);

  if (httpAgentMatch) {
    subject = `atomic:agent:${httpAgentMatch[1]}`;
  }

  return { privateKey, subject, initialDrive: parsed.initialDrive };
};

/**
 * The subject a pre-DID secret was issued under, if it is one.
 *
 * This is the only place that information survives. A modern secret carries
 * `did:ad:agent:{pubkey}`, which is derivable from the private key and so says
 * nothing new — but an older one carries `https://server/agents/{pubkey}`,
 * which names *the server the identity came from*. That cannot be recovered
 * from the key, and {@link decodeSecret} rewrites it to the DID and drops it.
 *
 * Without it the Agent's real resource — its name, and the `drives` it owns —
 * is unreachable, because nothing links the DID to where the old server
 * actually stored the Agent.
 *
 * Returns undefined for a modern secret, or for anything unparseable: this
 * runs on a sign-in path that must not fail because of it.
 */
export const legacySubjectFromSecret = (secret: string): string | undefined => {
  try {
    const parsed = JSON.parse(
      new TextDecoder().decode(secretBytes(secret)),
    ) as {
      subject?: string;
    };
    const subject = parsed?.subject;

    if (typeof subject !== 'string') return undefined;

    return /^https?:\/\/[^/]+\/agents\/.+$/.test(subject) ? subject : undefined;
  } catch {
    return undefined;
  }
};

export interface KeyPair {
  publicKey: string;
  privateKey: string;
}

const newKeys = new Set<string>();

/** Whether this page made the key and nothing was made with it yet. Answers
 *  yes once. */
export const takeNewKey = (publicKey: string): boolean =>
  newKeys.delete(publicKey);

export async function generateKeyPair(): Promise<KeyPair> {
  const privateBytes = utils.randomSecretKey();
  const publicBytes = await getPublicKey(privateBytes);
  const privateKey = encodeB64Url(privateBytes);
  const publicKey = encodeB64Url(publicBytes);
  newKeys.add(publicKey);

  return {
    publicKey,
    privateKey,
  };
}
