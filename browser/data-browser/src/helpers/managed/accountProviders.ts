import type { Agent } from '@tomic/lib';
import { hasManagedApi, managedFetch } from './api';
import { signAgentChallenge } from './agentProof';
import { noteManagedSessionChanged } from './session';

/** The "Continue with …" options, in the order they are shown. */
export const SIGN_IN_PROVIDERS = [
  'google',
  'apple',
  'github',
  'microsoft',
] as const;
export type SignInProvider = (typeof SIGN_IN_PROVIDERS)[number];

export type AccountProviders = {
  /** Each "Continue with …" the account service has configured. */
  [P in SignInProvider]: boolean;
} & {
  /** Signing in to the account is enough to unlock the identity. */
  assisted_recovery: boolean;
};

const NONE: AccountProviders = {
  google: false,
  apple: false,
  github: false,
  microsoft: false,
  assisted_recovery: false,
};
let pending: Promise<AccountProviders> | null = null;

/**
 * What the account service offers, read once per page. A build that knows no
 * account service (the FOSS release, a self-hosted node) asks nobody and gets
 * nothing, so it never depends on atomic.place.
 */
export function getAccountProviders(): Promise<AccountProviders> {
  if (!hasManagedApi()) return Promise.resolve(NONE);
  pending ??= managedFetch('/auth/providers')
    .then(res => (res.ok ? res.json() : NONE))
    .then((body: Partial<AccountProviders>) => ({
      google: body?.google === true,
      apple: body?.apple === true,
      github: body?.github === true,
      microsoft: body?.microsoft === true,
      assisted_recovery: body?.assisted_recovery === true,
    }))
    .catch(() => {
      // Not cached: a network blip must not switch these off for the rest of
      // the page's life.
      pending = null;

      return NONE;
    });

  return pending;
}

/**
 * Where "Continue with Google" (or another provider) starts, on the account
 * service, returning to `returnTo` (this page) once signed in.
 */
export function providerSignInUrl(
  provider: SignInProvider,
  portalUrl: string,
  returnTo: string,
): string {
  const start = new URL(`/api/auth/${provider}/start`, portalUrl);
  start.searchParams.set('next', returnTo);

  return start.toString();
}

/**
 * Prove this browser's identity to the service, so the account that the link
 * creates is linked to it. Registering must not fail because of it: without a
 * proof the email goes alone.
 */
async function proveAgent(agent: Agent) {
  try {
    return agent.subject
      ? await signAgentChallenge(agent, agent.subject)
      : null;
  } catch {
    return null;
  }
}

/**
 * The service mails no more links to new addresses without a bot check, which
 * only its own page can show: continue at `emailSignInUrl`. The message is the
 * service's own text.
 */
export class BotCheckRequiredError extends Error {
  public override name = 'BotCheckRequiredError';
}

/**
 * The portal page that sends the sign-in link to `email` by itself, after its
 * bot check. `/link` is the page that takes `via` and `email`; without a code
 * it only signs in, so nothing is connected or approved there.
 */
export function emailSignInUrl(portalUrl: string, email: string): string {
  const url = new URL('/link', portalUrl);
  url.searchParams.set('via', 'email');
  url.searchParams.set('email', email.trim());

  return url.toString();
}

export type SentAccountEmail = {
  /** The link itself, where the service hands it out (local development). */
  magicLink: string | null;
  /** What makes the code in the email usable here and nowhere else, for
   * `signInWithEmailCode`. Null from a service that mails only a link. A
   * secret: keep it in memory, never log or store it. */
  codeRequest: string | null;
};

/**
 * Email a sign-in link and a code. The link opens on the portal, which
 * continues in this web app (`web_app`; an older service ignores it and stays
 * on its own page); this page notices the session through the shared cookie.
 * The code is typed here. Throws a `BotCheckRequiredError` when only the
 * portal can send the email.
 */
export async function sendAccountEmailLink(
  email: string,
  agent?: Agent,
): Promise<SentAccountEmail> {
  const proof = agent ? await proveAgent(agent) : null;
  const res = await managedFetch('/signup', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      email: email.trim(),
      web_app: true,
      code: true,
      ...(proof ? { agent: proof } : {}),
    }),
  });
  const body = await res.json().catch(() => null);

  if (!res.ok) {
    const message =
      typeof body?.error === 'string'
        ? body.error
        : 'Could not send the sign-in link. Try again.';

    throw body?.code === 'bot_check_required'
      ? new BotCheckRequiredError(message)
      : new Error(message);
  }

  const text = (value: unknown) =>
    typeof value === 'string' && value ? value : null;

  return {
    magicLink: text(body?.magic_link),
    codeRequest: text(body?.code_request),
  };
}

/** The code expired, was used, or was guessed wrong too often: typing it again
 * cannot help, only a new email. The link in the old one may still work. */
export class EmailCodeSpentError extends Error {
  public override name = 'EmailCodeSpentError';
}

/**
 * Sign in with the code from the email `sendAccountEmailLink` sent. Ends with
 * the shared session cookie set, as the link does. Throws an error to show
 * when the code is refused, an `EmailCodeSpentError` when it is no use anymore.
 */
export async function signInWithEmailCode(
  codeRequest: string,
  code: string,
): Promise<void> {
  const res = await managedFetch('/login/code', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ code_request: codeRequest, code }),
  }).catch(() => null);

  if (!res?.ok) {
    const body = await res?.json().catch(() => null);
    // Outside the `throw`, where wuchale does not look for texts.
    const fallback = !res
      ? 'Could not reach your account. Check your connection and try again.'
      : res.status === 401
        ? 'That code is not right. Check the email and try again.'
        : res.status === 410
          ? 'This code no longer works. Ask for a new email.'
          : 'Could not sign in with the code. Try again.';
    // A refused code is told in the app's language; the service only knows
    // English.
    const refused = res?.status === 401 || res?.status === 410;
    const message =
      !refused && typeof body?.error === 'string' ? body.error : fallback;

    throw res?.status === 410
      ? new EmailCodeSpentError(message)
      : new Error(message);
  }

  noteManagedSessionChanged();
}

export type CloudServerOffer = {
  /** What Cloud Server costs ("€30/month"), if the service says. */
  price?: string;
  /** A Cloud Server can publish websites. Off unless the service says so. */
  websiteHosting: boolean;
};

const offers = new Map<string, Promise<CloudServerOffer>>();

/** What the service says about Cloud Server, asked once per page. Never an offer of our own. */
export function getCloudServerOffer(
  service: string,
): Promise<CloudServerOffer> {
  const known = offers.get(service);

  if (known) return known;

  const offer = fetch(new URL('/api/auth/providers', service), {
    credentials: 'omit',
  })
    .then(res => res.json())
    .then(body => {
      const price = body?.cloud_server_price_from;

      return {
        price:
          typeof price === 'string' && price.length <= 40 ? price : undefined,
        websiteHosting: body?.website_hosting === true,
      };
    })
    .catch(() => ({ websiteHosting: false }));

  offers.set(service, offer);

  return offer;
}

/** What the service says Cloud Server costs ("€30/month"), if it says. Never a price of our own. */
export const getCloudServerPrice = (service: string) =>
  getCloudServerOffer(service).then(offer => offer.price);
