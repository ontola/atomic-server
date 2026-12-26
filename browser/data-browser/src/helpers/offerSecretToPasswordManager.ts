import { Agent } from '@tomic/react';

/** Chromium only, so it is not in TypeScript's DOM library. */
type PasswordCredentialConstructor = new (data: {
  id: string;
  name?: string;
  password: string;
}) => Credential;

/**
 * The username a password manager files a secret under. A manager keeps one
 * password per site and username, so two accounts with the same name would
 * overwrite each other, and a lost secret cannot be recovered. The end of the
 * agent's own id keeps them apart.
 */
export function secretUsername(name: string | undefined, secret: string) {
  // @wc-ignore
  const label = name?.trim() || 'Atomic';

  try {
    const id = Agent.fromSecret(secret, 'js').subject?.slice(-6);

    return id ? `${label} (${id})` : label;
  } catch {
    return label;
  }
}

/**
 * Ask the browser's own password manager to save the secret. Only Chromium has
 * this; elsewhere it does nothing. Whether the person accepts is not reported
 * back, so a caller must never say that the secret was saved.
 */
export async function offerSecretToBrowser(
  username: string,
  secret: string,
): Promise<void> {
  const { PasswordCredential } = window as Window & {
    PasswordCredential?: PasswordCredentialConstructor;
  };

  if (!PasswordCredential || !navigator.credentials) return;

  try {
    await navigator.credentials.store(
      new PasswordCredential({
        id: username,
        name: username,
        password: secret,
      }),
    );
  } catch (e) {
    console.warn('The browser could not offer to save the secret', e);
  }
}
