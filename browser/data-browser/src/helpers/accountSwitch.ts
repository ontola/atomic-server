// @wc-ignore-file
// Switching between the accounts kept on this device. An account is one agent
// (one key); the others are the identities `agentStorage` keeps aside.
//
// A switch swaps what is stored and then loads the page again: nothing of the
// previous account (store, open tabs, chats, local database, sockets, account
// session) can then still be in memory, without resetting each of them by hand.
// Accounts stay apart: nothing is handed over or shared, unlike a guest who
// signs in to an account (`bringAlong.ts`).
import {
  core,
  dataBrowser,
  removeCookieAuthentication,
  type Store,
} from '@tomic/react';
import {
  activateKeptAgent,
  archiveStoredAgent,
  forgetKeptAgent,
  readPreviousIdentities,
  readStoredAgentSubject,
  saveAgentToIDB,
  type KeptAccountDetails,
  type PreviousIdentity,
} from './agentStorage';
import { adoptKeptAgentOnDevice } from './adoptAgent';
import { isClientDbEnabled } from './clientDbMode';
import { subjectsToLock } from './deviceLock';
import { driveStorage } from './driveStorage';
import { restoreSessionDbKey } from './localDbKey';
import {
  endLeftSession,
  getDeviceSession,
  getManagedApiBase,
  hasManagedApi,
  markSessionLeft,
  revokeDeviceSession,
  setManagedDeviceToken,
} from './managed/api';
import { canHoldProviderCookie } from './managed/providerCookie';
import {
  clearManagedAccountBinding,
  readManagedAccountBinding,
  writeManagedAccountBinding,
} from './managed/binding';
import { readCachedBackups } from './managed/recovery';
import {
  accountAddress,
  getManagedAccountOrNull,
  suspendManagedSession,
} from './managed/session';
import { serverURLStorage } from './serverURLStorage';
import { isRunningInTauri } from './tauri';
import { sameAgentKey } from './verifyAgentSecret';
import { withDeadline } from './withDeadline';
import { readViewFile } from '../chunks/AppPage/viewFiles';
import { paths } from '../routes/paths';

/** Changes with every switch, so other tabs notice (`storage` event). */
const SWITCH_KEY = 'atomic.accountSwitch';
/** How long a switch waits for the account service, or another tab for saves. */
const WAIT_MS = 3_000;
const SAVE_WAIT_MS = 10_000;

/** This device no longer holds everything the account needs: sign in again. */
export class SignInNeededError extends Error {}

/** The accounts kept on this device, without the one in use. */
export async function listKeptAccounts(): Promise<PreviousIdentity[]> {
  const active = await readStoredAgentSubject();

  return (await readPreviousIdentities()).filter(
    entry => !active || !sameAgentKey(entry.subject, active),
  );
}

/**
 * Whether this device may hold the only copy of an account's key: a guest that
 * never got a backup. Such a key is never dropped without asking. An entry
 * from before accounts could be switched has no details and does not say
 * whether it was a guest, and one with unhosted drives was, so both count too.
 */
export function mayBeOnlyCopy(
  store: Pick<Store, 'isUnhostedDrive'>,
  { subject, pendingBackup, unhostedDrives, details }: PreviousIdentity,
): boolean {
  return (
    !!pendingBackup ||
    ((store.isUnhostedDrive(subject) ||
      unhostedDrives.length > 0 ||
      Object.keys(details ?? {}).length === 0) &&
      !readCachedBackups().some(b => sameAgentKey(b.agent_subject, subject)))
  );
}

/** Switch to a kept account. The page is replaced when this resolves. */
export async function switchAccount(
  store: Store,
  subject: string,
): Promise<void> {
  await lockKeptAccounts(store);
  const target = (await listKeptAccounts()).find(entry =>
    sameAgentKey(entry.subject, subject),
  );
  if (!target) throw new SignInNeededError();

  if (
    isClientDbEnabled() &&
    globalThis.crypto?.subtle &&
    !(await restoreSessionDbKey(target.subject, target.record.vaultProof))
  )
    throw new SignInNeededError();

  await leaveCurrentAccount(store, target);
}

/**
 * Leave the current account signed in on this device and open the sign-in
 * screen. The device is signed out meanwhile, so whatever happens there, by
 * secret, email or a new account, cannot reach or merge with this one.
 */
export async function addAccount(store: Store): Promise<void> {
  await leaveCurrentAccount(store);
}

/** Forget a kept account's key on this device. */
export async function removeAccount(account: PreviousIdentity): Promise<void> {
  await forgetKeptAgent(account.subject);
  const session = account.details?.deviceSession;
  if (session) void revokeDeviceSession(session);
}

/**
 * A lock covers every account on the device. `due`: the accounts whose own
 * policy is due, or all of them because the account in use was locked. A key that may exist nowhere else
 * stays: nothing could ever unlock it again.
 */
export async function lockKeptAccounts(
  store: Pick<Store, 'isUnhostedDrive'>,
  due: string[] | 'all' = subjectsToLock(),
): Promise<void> {
  if (due.length === 0) return;

  for (const account of await listKeptAccounts()) {
    if (
      (due === 'all' || due.some(s => sameAgentKey(s, account.subject))) &&
      !mayBeOnlyCopy(store, account)
    )
      await removeAccount(account);
  }
}

/** Lock now: the account in use and the others. */
export async function lockAllAccounts(
  store: Pick<Store, 'isUnhostedDrive'>,
): Promise<void> {
  await saveAgentToIDB(undefined);
  await lockKeptAccounts(store, 'all');
}

/** How often and how long to wait for a node that is still starting. */
const NODE_ATTEMPTS = 20;
const NODE_RETRY_MS = 1_000;

/**
 * At start: a switch that was cut off can leave the desktop node on another
 * account than the window. Without kept accounts there was no switch, and a
 * node that already acts as this account, or holds no secret for it, changes
 * nothing.
 */
export async function realignNode(): Promise<void> {
  if (!isRunningInTauri()) return;

  for (let attempt = 1; ; attempt++) {
    // Read again each time: the person may have switched meanwhile.
    const active = await readStoredAgentSubject();
    const kept = (await readPreviousIdentities()).map(entry => entry.subject);
    // Only at first: a lock can drop the account the node is on meanwhile.
    if (!active || (attempt === 1 && kept.length === 0)) return;

    try {
      await adoptKeptAgentOnDevice(active, kept);

      return;
    } catch (e) {
      if (attempt === NODE_ATTEMPTS)
        return console.warn(
          '[account] the node may act as another account:',
          e,
        );
    }

    await new Promise(resolve => setTimeout(resolve, NODE_RETRY_MS));
  }
}

/** Everything before `activateKeptAgent` can fail and leaves the current
 * account in use; everything after it cannot, or only delays the page load. */
async function leaveCurrentAccount(
  store: Store,
  target?: PreviousIdentity,
): Promise<void> {
  await storePendingEdits(store);

  const current = await readStoredAgentSubject();
  const deviceSession = getDeviceSession();
  const account = hasManagedApi()
    ? await withDeadline(getManagedAccountOrNull(), WAIT_MS, null)
    : null;
  const cookieAccount =
    hasManagedApi() && canHoldProviderCookie(getManagedApiBase())
      ? (account?.email ?? readManagedAccountBinding()?.owner_email)
      : undefined;

  if (current) {
    await archiveStoredAgent(current, [], {
      ...(await describeAccount(store, current)),
      ...(account && { address: accountAddress(account) }),
      deviceSession,
    });
  }

  const kept = (await readPreviousIdentities()).map(entry => entry.subject);

  if (target && !(await adoptKeptAgentOnDevice(target.subject, kept)))
    throw new SignInNeededError();

  try {
    await activateKeptAgent(target?.subject);
  } catch (e) {
    if (target && current) await adoptKeptAgentOnDevice(current, kept);
    throw e;
  }

  // From here on this page belongs to an account that is not the active one.
  suspendManagedSession();
  driveStorage.stopFollowing();

  try {
    applyDetails(target);

    if (cookieAccount) {
      markSessionLeft(cookieAccount);
      // Retried before the next account request when it does not work now.
      await withDeadline(endLeftSession(), WAIT_MS, undefined);
    }
  } catch (e) {
    console.warn('[account] switched, but not everything was put back:', e);
  } finally {
    openAsActiveAccount(target ? '/' : `${paths.welcome}?step=signin`);
  }
}

/** Put back what is stored per browser rather than per account. */
function applyDetails(target?: PreviousIdentity): void {
  const { drive, server, binding, deviceSession } = target?.details ?? {};

  // First, so other tabs stop before they see the rest change.
  localStorage.setItem(SWITCH_KEY, `${Date.now()}`);
  // An OpenRouter sign-in under way must not hand its key to the next account.
  localStorage.removeItem('atomic.ai.openrouter-code-verifier');
  removeCookieAuthentication();
  setManagedDeviceToken(deviceSession?.token ?? null, deviceSession?.portal);

  if (binding) {
    writeManagedAccountBinding(
      binding.owner_email,
      binding.expected_agent_subject,
    );
  } else {
    clearManagedAccountBinding();
  }

  if (server) serverURLStorage.set(server.url, server.explicit);
  const { privateDrive, initialDrive } = target?.record ?? {};
  driveStorage.set(drive || privateDrive || initialDrive || '');
}

/** Every edit is in the account's own database and save queue before it is left:
 * the queue is per agent, and goes on when the account is used again. */
async function storePendingEdits(store: Store): Promise<void> {
  const stored = await withDeadline(
    store
      .flushScheduledSaves()
      .then(() => store.outbox.whenHydrated())
      .then(() => store.outbox.flush())
      .then(() => true),
    SAVE_WAIT_MS,
    false,
  );

  if (!stored || store.hasUnstoredEdits())
    throw new Error('Your last edit is still being saved.');
}

async function describeAccount(
  store: Store,
  subject: string,
): Promise<KeptAccountDetails> {
  const binding = readManagedAccountBinding();
  const url = serverURLStorage.get();
  const details: KeptAccountDetails = {
    drive: driveStorage.get(),
    server: url
      ? { url, explicit: serverURLStorage.wasExplicitlyChosen() }
      : undefined,
    binding:
      binding && sameAgentKey(binding.expected_agent_subject, subject)
        ? binding
        : undefined,
  };
  const inUse = store.getAgent()?.subject;

  // This tab may still be on another account than the stored one.
  if (inUse && sameAgentKey(inUse, subject)) {
    const agent = store.getResourceLoading(inUse);
    const name = agent.get(core.properties.name);
    const icon = agent.get(dataBrowser.properties.icon);
    const emoji = agent.get(dataBrowser.properties.emoji);
    if (typeof name === 'string') details.name = name;
    details.emoji = typeof emoji === 'string' ? emoji : undefined;
    details.picture =
      typeof icon === 'string'
        ? await withDeadline(pictureOf(store, icon), WAIT_MS, undefined).catch(
            () => undefined,
          )
        : undefined;
  }

  return details;
}

/** Avatars are cropped small before they are uploaded; anything else is no
 * picture to keep a copy of. */
const MAX_PICTURE_BYTES = 200_000;

async function pictureOf(
  store: Store,
  icon: string,
): Promise<string | undefined> {
  const file = await readViewFile(store, icon, () => undefined);
  if (!file || file.size > MAX_PICTURE_BYTES) return undefined;

  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result));
    reader.onerror = () => reject(reader.error);
    reader.readAsDataURL(file);
  });
}

/** Load the app anew. Not the page that is open: it is the other account's. */
function openAsActiveAccount(path: string): void {
  sessionStorage.clear();
  window.location.replace(path);
}

/**
 * Another tab switched accounts: store what is being typed here as the account
 * it was typed as, then start over as the active one. Also for a page the
 * browser kept in memory and brings back with the Back button.
 */
export function followAccountSwitches(store: Store): void {
  const opened = localStorage.getItem(SWITCH_KEY);
  let following = false;

  const follow = () => {
    if (following || localStorage.getItem(SWITCH_KEY) === opened) return;
    following = true;
    suspendManagedSession();
    driveStorage.stopFollowing();
    void withDeadline(store.flushScheduledSaves(), WAIT_MS, undefined)
      .catch(() => undefined)
      .then(() =>
        openAsActiveAccount(
          // The desktop search window is only ever this one page.
          window.location.pathname === paths.launcher ? paths.launcher : '/',
        ),
      );
  };

  window.addEventListener('storage', event => {
    if (event.key === SWITCH_KEY) follow();
  });
  window.addEventListener('pageshow', event => {
    if (event.persisted) follow();
  });
}
