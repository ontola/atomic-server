import {
  engageAccountService,
  getRememberedManagedPortalUrl,
  getRuntimeManagedPortalUrl,
} from './api';
// Turning on hosted sync for a local or server-hosted drive —
// the Cloud Server action on the /sync page. This is the bridge between
// the open-core connection layer (connect a server, promote a local drive) and
// the SaaS control plane (account + per-drive enrollment that assigns a node).
//
// The steps, in order, because they depend on each other:
//   1. There must be a managed account/session — without one there's nothing to
//      enroll against, so we bail out asking the caller to send the user to the
//      portal to sign up.
//   2. Create the enrollment, signed: the control plane issues a challenge that
//      the drive's agent signs with its key (plus the drive's genesis
//      certificate for a non-personal drive), proving it controls the drive
//      before anyone can host it under their account. The control plane then
//      picks an available node and returns its `http_origin`; only after the
//      enrollment exists will that node ACCEPT the drive's pushed commits
//      (open nodes admit anything; a managed node checks the enrollment first).
//   3. A remote drive is copied by its source server, with verified receipt.
//      An unhosted drive connects to the assigned node before promotion.

import { getManagedAccount, noteManagedSessionChanged } from './session';
import { safePortalUrl } from './api';
import { createManagedSyncEnrollment, genesisCertOf } from './enrollment';
import { getManagedEnrollments } from './enrollmentApi';
import { sameDrive } from '../driveSubjects';
import type { ManagedInfo } from '../managedServer';
import { isRunningInTauri } from '../tauri';
import { isE2E } from '../../config';
import {
  createReplicationProof,
  signRequest,
  type Agent,
  type Store,
} from '@tomic/react';

/**
 * The portal this build or the connected node names, never the default: "is
 * this a hosted build", not "is there an account to offer" (that is
 * {@link getAccountServiceUrl}).
 */
export function getManagedPortalUrl(info?: ManagedInfo | null): string | null {
  const runtime = getRuntimeManagedPortalUrl();
  if (runtime) return runtime;
  const fromEnv =
    typeof import.meta !== 'undefined'
      ? (import.meta.env?.VITE_MANAGED_PORTAL_URL as string | undefined)
      : undefined;

  if (fromEnv) return fromEnv.replace(/\/+$/, '');

  if (info?.portalUrl) return info.portalUrl;

  return null;
}

/**
 * The account service (sign-up, backup, hosting) this install offers, or null
 * when there is none: the configured or remembered portal, else
 * `VITE_DEFAULT_ACCOUNT_PORTAL`, else atomic.place. The value `none` turns it
 * off (an empty value counts as unset), and an e2e build has none by default.
 *
 * An offer, not a connection: nothing contacts it until a flow engages it
 * (`engageAccountService`). Offers show with a service, features that need an
 * account show with a session (`useAccountState`).
 */
export function getAccountServiceUrl(info?: ManagedInfo | null): string | null {
  const configured = safePortalUrl(
    getManagedPortalUrl(info) ?? getRememberedManagedPortalUrl(),
  );

  if (configured) return configured;

  const fromEnv = import.meta.env?.VITE_DEFAULT_ACCOUNT_PORTAL as
    | string
    | undefined;

  if (fromEnv === 'none') return null;

  // An e2e build never dials the public service: specs that need a portal
  // name one (managed `/server` info, or a configured URL).
  if (!fromEnv && isE2E()) return null;

  return safePortalUrl(fromEnv || 'https://atomic.place') ?? null;
}

/** Whether `url` is a node under the account service's domain (`node1.atomic.place`). */
export function isAccountServiceNode(url: string): boolean {
  const service = getAccountServiceUrl();

  try {
    return (
      !!service &&
      new URL(url).hostname.endsWith(`.${new URL(service).hostname}`)
    );
  } catch {
    return false;
  }
}

/**
 * Whether `drive` already has a live enrollment on the control plane.
 * Throws when the account or enrollment lookup is unavailable. Callers must
 * keep that state unknown; it is not evidence that hosting is disabled.
 */
export async function driveHasCloudEnrollment(drive: string): Promise<boolean> {
  const enrollments = await getManagedEnrollments(true);

  return enrollments.some(
    e => sameDrive(drive, e.drive_subject) && e.status !== 'Disabled',
  );
}

/** A window hosting the portal's login/signup UI, abstracted over Tauri vs web. */
type AuthWindowHandle = {
  close: () => Promise<void>;
  isClosed: () => Promise<boolean>;
};

/**
 * Open the portal in a child window that SHARES this app's cookie jar, so the
 * session cookie the portal's login sets is visible to the app — no token ever
 * crosses a process boundary. In Tauri that's a WebviewWindow (same WKWebView
 * data store); in a plain browser, a popup (same browser). The portal owns all
 * account UX; the open core only points a window at it.
 */
async function openAuthWindow(url: string): Promise<AuthWindowHandle> {
  if (isRunningInTauri()) {
    const { WebviewWindow } = await import('@tauri-apps/api/webviewWindow');
    const label = 'managed-auth';
    const existing = await WebviewWindow.getByLabel(label);

    if (existing) {
      await existing.setFocus();
    } else {
      // eslint-disable-next-line no-new -- constructing the window IS the effect
      new WebviewWindow(label, {
        url,
        title: 'Sign in',
        width: 480,
        height: 760,
      });
    }

    return {
      close: async () => {
        const win = await WebviewWindow.getByLabel(label);

        if (win) await win.close();
      },
      isClosed: async () => (await WebviewWindow.getByLabel(label)) === null,
    };
  }

  const popup = window.open(url, 'managed-auth', 'width=480,height=760');

  return {
    close: async () => popup?.close(),
    isClosed: async () => !popup || popup.closed,
  };
}

const AUTH_POLL_MS = 1500;
const AUTH_TIMEOUT_MS = 3 * 60 * 1000;

function delay(ms: number): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, ms));
}

/**
 * Open the portal and resolve true once the user has signed in — detected by
 * polling OUR OWN `/api/me` (the shared cookie jar means the portal's login is
 * visible here). Resolves false if the user closes the window or it times out.
 * The portal needs no awareness of being embedded.
 */
export async function ensureManagedSession(
  portalUrl: string,
): Promise<boolean> {
  engageAccountService(portalUrl);

  if (await getManagedAccount({ fresh: true }).catch(() => null)) return true;

  // Not an address this app opens (see safePortalUrl): reported as "no
  // session" rather than thrown, which is the caller's existing fallback.
  const portal = safePortalUrl(portalUrl);

  if (!portal) return false;

  // `embed=1` asks the portal for its sign-in form rather than its landing
  // page: the user came here from a "back up this drive" button, so the sales
  // pitch is a detour.
  const win = await openAuthWindow(`${portal}/?embed=1`);
  const start = Date.now();

  try {
    while (Date.now() - start < AUTH_TIMEOUT_MS) {
      await delay(AUTH_POLL_MS);

      if (await getManagedAccount({ fresh: true }).catch(() => null)) {
        noteManagedSessionChanged();

        return true;
      }

      if (await win.isClosed()) return false;
    }

    return false;
  } finally {
    await win.close();
  }
}

export type EnableCloudSyncResult =
  | { ok: true; httpOrigin: string; replicated: boolean }
  | { ok: false; reason: 'no-account'; portalUrl: string | null };

/**
 * Enroll `drive` in Cloud Server and start syncing it to the assigned node. See
 * the file header for the ordering. Returns `{ ok: false, reason:'no-account' }`
 * (never throws) when there's no session, so the caller can route the user to
 * the portal; throws on a real enrollment/connection failure.
 */
export async function enableCloudSyncForDrive(params: {
  store: Store;
  drive: string;
  agentSubject: string;
  setServer: (url: string) => void;
  managedInfo?: ManagedInfo | null;
  /** Server holding the complete drive, when this is not an unhosted drive. */
  sourceServer?: string;
  hostingConsentAccepted?: boolean;
}): Promise<EnableCloudSyncResult> {
  const { store, drive, agentSubject, setServer, managedInfo } = params;

  if (params.hostingConsentAccepted !== true) {
    throw new Error('Agree to Cloud Server hosting before continuing.');
  }

  const account = await getManagedAccount().catch(() => null);

  if (!account) {
    return {
      ok: false,
      reason: 'no-account',
      portalUrl: getAccountServiceUrl(managedInfo),
    };
  }

  const wasUnhosted = store.isUnhostedDrive(drive);

  // The proof needs the key (the store's agent) and, for a drive that is not
  // the agent's personal one, the drive's genesis certificate. A drive we
  // cannot load locally is enrolled without the certificate; the control plane
  // then decides whether it can still prove control from the key alone.
  const agent = store.getAgent();
  const genesisCert = await store
    .getResource(drive)
    .then(resource => genesisCertOf(resource))
    .catch(() => undefined);

  const enrollment = await createManagedSyncEnrollment({
    driveSubject: drive,
    agentSubject,
    agent: agent?.subject === agentSubject ? agent : undefined,
    genesisCert,
    hostingConsentVersion: 1,
  });

  const httpOrigin = enrollment.http_origin;

  if (!httpOrigin) {
    throw new Error(
      'Cloud Server did not return a server address. Retry setup shortly.',
    );
  }

  // A browser may only have a partial cache. Have the source server push its
  // complete drive and verify the remote hash before reporting success.
  // Keep reading from the source.
  if (
    !wasUnhosted &&
    params.sourceServer &&
    new URL(params.sourceServer).origin !== new URL(httpOrigin).origin
  ) {
    if (!agent || agent.subject !== agentSubject) {
      throw new Error(
        'Sign in with the identity that owns this drive to set up hosting.',
      );
    }

    await copyDriveToServer({
      drive,
      agent,
      source: params.sourceServer,
      target: httpOrigin,
    });

    return { ok: true, httpOrigin, replicated: true };
  }

  // React's setting update is asynchronous. Reset the store connection now,
  // or the wait below may see the old server as connected and push there.
  store.setServerUrl(httpOrigin, { connect: false });
  setServer(httpOrigin);

  // Force a fresh socket. `setServerUrl` opens none when this device was
  // disconnected by hand (a flag that survives reloads), and reuses a socket
  // left over from an earlier attempt at the same node. Either way the wait
  // used to run out its 20 seconds with nothing to say why.
  await store.reconnect(20_000).catch((error: unknown) => {
    throw new Error(
      `Could not connect to the Cloud Server node: ${
        error instanceof Error ? error.message : String(error)
      } Retry setup.`,
    );
  });

  // The enrollment admits this workspace only. A standalone agent profile
  // is not an enrolled drive; syncing it separately is refused by managed
  // nodes. Authentication verifies the key in the agent DID directly.

  // Also for a drive that was already synced elsewhere: switching servers
  // copies nothing, and reporting success without this left the node without
  // the drive root, so every later commit was refused as "Parent not found".
  await store.syncDriveToServerAndVerify(drive);

  return { ok: true, httpOrigin, replicated: false };
}

/**
 * Have `source` copy its complete `drive` to `target`, and check that it
 * arrived. The source has no rights on the drive at the target, so it takes a
 * proof that `agent` signs for this one copy.
 */
export async function copyDriveToServer({
  drive,
  agent,
  source,
  target,
}: {
  drive: string;
  agent: Agent;
  source: string;
  target: string;
}): Promise<void> {
  const url = new URL('/replicate-drive', source).toString();
  const headers = await signRequest(url, agent, {
    'Content-Type': 'application/json',
    Accept: 'application/json',
  });
  const auth = await createReplicationProof(drive, target, agent);
  const response = await fetch(url, {
    method: 'POST',
    headers,
    body: JSON.stringify({ drive, target, auth }),
    signal: AbortSignal.timeout(120_000),
  });

  if (!response.ok) {
    // The source server says why (no copy of the drive, no write rights,
    // the cloud server unreachable): a bare "HTTP 500" left nothing to act
    // on (Sentry ATOMIC-BROWSER-2A).
    const reason = await serverErrorDescription(response);

    throw new Error(
      `Could not replicate this drive to Cloud Server (HTTP ${response.status}${reason ? `: ${reason}` : ''}). Your source server is still connected. Retry setup after checking that it supports replication and can reach the cloud server.`,
    );
  }
}

/** The `description` of an Atomic Server error response (JSON-AD), or its
 *  text when it is not JSON; empty when there is none. Kept short, since it
 *  goes into a sentence. */
async function serverErrorDescription(response: Response): Promise<string> {
  const text = await response.text?.().catch(() => '');

  if (!text) return '';

  let description: unknown = text;

  try {
    description =
      JSON.parse(text)?.['https://atomicdata.dev/properties/description'];
  } catch {
    // Not JSON: the text itself.
  }

  if (typeof description !== 'string') return '';

  const trimmed = description.trim();

  return trimmed.length > 300 ? `${trimmed.slice(0, 300)}…` : trimmed;
}
