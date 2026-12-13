import type { Agent } from '@tomic/lib';
import { signAgentChallenge } from './agentProof';
import {
  engageAccountService,
  getManagedApiBase,
  getManagedDeviceToken,
  hasManagedApi,
  managedFetch,
  setManagedDeviceToken,
} from './api';
import { readManagedAccountBinding } from './binding';
import { getAccountServiceUrl } from './cloudSync';
import { canHoldProviderCookie } from './deviceLink';
import { readCachedBackups, sameAgent } from './recovery';
import { getManagedAccount, noteManagedSessionChanged } from './session';
import { isRunningInTauri } from '../tauri';

/**
 * One sign-in for the app and the account: the identity this device has
 * unlocked also signs the account in, so nobody is signed in on one side and
 * out on the other. The account's own secret sign-in does the work
 * (`POST /api/auth/agent`): the control plane issues a challenge for the
 * agent, the key signs it the way `@tomic/lib` signs any request, and the
 * account linked to that agent gets the shared session cookie.
 *
 * A browser on the account's own site gets the cookie. The desktop and
 * Android apps cannot hold it, so they ask for the session in the answer
 * (`bearer=true`) and keep it as a device link's token. Any other origin (a
 * self-hosted browser app) links its device instead. A self-hosted node has no
 * account to sign in to.
 */

/** Agents already tried on this page load, so a refusal is not repeated. */
const attempted = new Set<string>();

/** Only for tests. */
export function resetAgentSessionAttempts(): void {
  attempted.clear();
}

/**
 * Whether this agent is known here as an account's identity: the account
 * binding names it, or this device holds the account's backup of it. A guest
 * or another unhosted identity has neither, and is never sent to the
 * account server.
 */
function knownAccountIdentity(agentSubject: string): boolean {
  const binding = readManagedAccountBinding();
  if (binding && sameAgent(binding.expected_agent_subject, agentSubject))
    return true;

  return readCachedBackups().some(backup =>
    sameAgent(backup.agent_subject, agentSubject),
  );
}

function portalOrigin(): string | null {
  try {
    return new URL(getManagedApiBase()).origin;
  } catch {
    return null;
  }
}

/**
 * Sign the account in with `agent` when it has no session yet. True when a
 * session now exists. `proven` skips the check that the agent is an account's
 * identity: the person just unlocked it, so asking costs one request at most.
 */
export async function signInAccountWithAgent(
  agent: Agent | undefined,
  { proven = false, retry = false }: { proven?: boolean; retry?: boolean } = {},
): Promise<boolean> {
  const subject = agent?.subject;
  if (!agent || !subject) return false;
  // Signing in is a flow that needs the account service.
  if (proven) engageAccountService(getAccountServiceUrl());
  if (!hasManagedApi()) return false;
  const cookie = canHoldProviderCookie(portalOrigin());
  // The apps keep the session as a token. A token that no longer works is
  // replaced; a working one is found by the account check below.
  const bearer = !cookie && isRunningInTauri();
  if (!cookie && !bearer) return false;
  if (cookie && getManagedDeviceToken()) return false;
  // A pasted secret is an explicit try, so it may be repeated.
  if (retry) attempted.delete(subject);
  if (attempted.has(subject)) return false;
  if (!proven && !knownAccountIdentity(subject)) return false;

  attempted.add(subject);

  try {
    if (await getManagedAccount()) return true;

    const proof = await signAgentChallenge(agent, subject);
    if (!proof) return false;
    const signedIn = await managedFetch(
      `/auth/agent?if_linked=true${bearer ? '&bearer=true' : ''}`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(proof),
      },
    );

    // A cookie session answers 204, an app's 200 with its token. A verified
    // identity without an account answers 200 with signed_in:false; no
    // follow-up account read is needed.
    if (bearer) {
      if (!signedIn.ok) return false;
      const { token } = (await signedIn.json()) as { token?: unknown };
      if (typeof token !== 'string' || !token) return false;
      setManagedDeviceToken(token, getManagedApiBase().replace(/\/api$/, ''));
    } else if (signedIn.status !== 204) {
      return false;
    }

    noteManagedSessionChanged();

    return !!(await getManagedAccount());
  } catch {
    // Unreachable or refused: the app works without the account session.
    return false;
  }
}
