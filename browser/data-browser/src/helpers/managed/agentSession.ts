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

export type SignInResult = 'signed-in' | 'unlinked' | 'unavailable';
type SignInOptions = { proven?: boolean; retry?: boolean };

/** Agents already tried on this page load, so a refusal is not repeated. */
const attempted = new Set<string>();
const inFlight = new Map<string, Promise<SignInResult>>();

const runningListeners = new Set<() => void>();

/** Whether an identity is signing the account in right now. */
export function isAccountSignInRunning(): boolean {
  return inFlight.size > 0;
}

export function onAccountSignInRunning(listener: () => void): () => void {
  runningListeners.add(listener);

  return () => {
    runningListeners.delete(listener);
  };
}

const tellRunning = () => runningListeners.forEach(listener => listener());

/** Only for tests. */
export function resetAgentSessionAttempts(): void {
  attempted.clear();
  inFlight.clear();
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
  options: SignInOptions = {},
): Promise<boolean> {
  return (await signIn(agent, options)) === 'signed-in';
}

/**
 * An explicit unlock can retry a failed lookup. Only a verified unlinked
 * identity can rule out a backup when this app supports account sign-in.
 */
export async function signInAccountForRecovery(
  agent: Agent,
): Promise<SignInResult> {
  // A linked browser has its own device session. It cannot replace that
  // session with a cookie, but can still use it to recover the workspace.
  if (!isRunningInTauri() && getManagedDeviceToken()) {
    const account = await getManagedAccount().catch(() => null);

    return account ? 'signed-in' : 'unavailable';
  }

  return signIn(agent, { proven: true, retry: true });
}

/**
 * The account sign-in someone asks for by pressing a button: with the identity
 * this app holds, or with a secret they typed. Asks the service again, also
 * when it was asked before.
 *
 * `unlinked` only when the service verified the identity and knows no account
 * for it. `not-here` when this app cannot carry a session that way (a
 * self-hosted address, or no account service), so nothing was asked.
 */
export async function signInWithIdentity(
  agent: Agent,
): Promise<SignInResult | 'not-here'> {
  engageAccountService(getAccountServiceUrl());
  const cookie = canHoldProviderCookie(portalOrigin());

  if (
    !hasManagedApi() ||
    (cookie ? !!getManagedDeviceToken() : !isRunningInTauri())
  )
    return 'not-here';

  return signIn(agent, { proven: true, retry: true });
}

async function signIn(
  agent: Agent | undefined,
  { proven, retry }: SignInOptions,
): Promise<SignInResult> {
  const subject = agent?.subject;
  if (!agent || !subject) return 'unavailable';
  // Signing in is a flow that needs the account service.
  if (proven) engageAccountService(getAccountServiceUrl());
  const native = isRunningInTauri();
  // Without an engaged service the apps cannot tell yet whether a backup
  // exists, unless this build has no account service at all (a FOSS desktop
  // build): then nothing can hold a backup and the device makes its own home.
  if (!hasManagedApi())
    return native && getAccountServiceUrl() ? 'unavailable' : 'unlinked';
  const cookie = canHoldProviderCookie(portalOrigin());
  // The apps keep the session as a token. A token that no longer works is
  // replaced; a working one is found by the account check below.
  const bearer = !cookie && native;
  if (!cookie && !bearer) return 'unlinked';
  if (cookie && getManagedDeviceToken()) return 'unlinked';

  const pending = inFlight.get(subject);
  if (pending) return pending;
  if (!retry && attempted.has(subject)) return 'unavailable';
  if (!proven && !knownAccountIdentity(subject)) return 'unavailable';

  attempted.add(subject);
  const request = authenticate(agent, subject, bearer);
  inFlight.set(subject, request);
  tellRunning();

  try {
    return await request;
  } finally {
    if (inFlight.get(subject) === request) inFlight.delete(subject);
    tellRunning();
  }
}

async function authenticate(
  agent: Agent,
  subject: string,
  bearer: boolean,
): Promise<SignInResult> {
  try {
    if (await getManagedAccount()) return 'signed-in';

    const proof = await signAgentChallenge(agent, subject);
    if (!proof) return 'unavailable';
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
    if (signedIn.status === 200) {
      const { signed_in, token } = (await signedIn.json()) as {
        signed_in?: unknown;
        token?: unknown;
      };
      if (signed_in === false && token === undefined) return 'unlinked';

      if (
        !bearer ||
        signed_in !== true ||
        typeof token !== 'string' ||
        !token.trim()
      ) {
        return 'unavailable';
      }

      setManagedDeviceToken(token, getManagedApiBase().replace(/\/api$/, ''));
    } else if (bearer || signedIn.status !== 204) {
      return 'unavailable';
    }

    noteManagedSessionChanged();

    return (await getManagedAccount()) ? 'signed-in' : 'unavailable';
  } catch {
    return 'unavailable';
  }
}
