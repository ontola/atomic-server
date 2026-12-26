// @wc-ignore-file
// Tell this device's embedded node to act as the signed-in agent.
//
// `atomic-server` mints an agent for itself on first boot and treats it as root
// of its own store. On a hosted server that's coherent — the server is a
// principal. On a phone it isn't: you are. Left alone, the node signs peer AUTH
// as that stranger, the other device's `check_read` denies it every subject,
// and the sync completes having moved nothing.
//
// This runs at the only moment the secret exists outside the keystore: sign-in.
// The private key is stored non-extractable (see `agentStorage.ts`), so the
// browser cannot hand it over a second time — the node persists it instead.
//
// Deliberately a Tauri command rather than an HTTP call: the embedded server
// listens on localhost, which any other app on Android can reach, and an
// endpoint that sets the node's root identity would be a handover of the
// device. Tauri IPC is callable only from our own webview.
//
// Best-effort by design. A failure here leaves the device usable — it just
// can't peer-sync until the next sign-in. It must never block onboarding.

import { isRunningInTauri } from './tauri';

async function invokeNode<T>(
  command: string,
  args: Record<string, unknown>,
): Promise<T> {
  const { invoke } = await import('@tauri-apps/api/core');

  return invoke<T>(command, args);
}

/** `kept`: the other accounts on this device. The node keeps the secret of the
 * agent it leaves when that is one of them. */
export async function adoptAgentOnDevice(
  secret: string,
  kept: string[] = [],
): Promise<void> {
  if (!isRunningInTauri()) {
    return;
  }

  try {
    await invokeNode('adopt_agent', { secret, kept });
  } catch (e) {
    console.error('[identity] the local node kept its own agent:', e);
  }
}

/**
 * Switch the node to an agent whose secret it kept. False when it does not
 * hold it: only a sign-in can hand it over. Throws when the switch failed. Not
 * best-effort, unlike a sign-in: a window that acts as one account over a node
 * that acts as another would sync and sign as the wrong one.
 */
export async function adoptKeptAgentOnDevice(
  subject: string,
  kept: string[],
): Promise<boolean> {
  return (
    !isRunningInTauri() ||
    invokeNode<boolean>('adopt_kept_agent', { subject, kept })
  );
}

/** Remove the secret the node keeps for an account that is not in use. */
export async function forgetAgentOnDevice(subject: string): Promise<void> {
  if (!isRunningInTauri()) return;

  try {
    await invokeNode('forget_agent', { subject });
  } catch (e) {
    console.error('[identity] the local node still keeps an agent:', e);
  }
}
