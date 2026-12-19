/** One script for the agent shell in the local database (`ClientDb.sh`). */
export interface ClientDbShellRun {
  script: string;
  /** The agent the script reads and writes as. */
  agent: string;
  /** The agent's key, able to sign only. Without it the script may only read. */
  signKey?: CryptoKey;
  /** `$DRIVE`: where commands work unless told otherwise. */
  drive?: string;
  /** `$DRIVES`, separated by spaces. */
  drives?: string;
}

/** What the WASM side calls to sign: the message in, the raw signature out. */
export function shellSigner(
  key: CryptoKey | undefined,
): ((message: Uint8Array) => Promise<Uint8Array>) | undefined {
  if (!key) return undefined;

  return async message =>
    new Uint8Array(
      await globalThis.crypto.subtle.sign(
        { name: 'Ed25519' },
        key,
        // A copy: the message is a view on WASM memory.
        new Uint8Array(message),
      ),
    );
}
