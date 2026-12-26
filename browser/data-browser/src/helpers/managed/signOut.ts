import { saveAgentToIDB } from '../agentStorage';
import { clearResourceOpens } from '../recentResources';
import { getManagedApiBase, hasManagedApi } from './api';
import { clearManagedAccountBinding } from './binding';
import {
  forgetCachedRecoverySecret,
  getRecoverySecret,
  readCachedBackups,
  sameAgent,
} from './recovery';
import { getManagedAccount, logoutManagedSession } from './session';
import { withDeadline } from '../withDeadline';

const BACKUP_CHECK_MS = 5_000;

/**
 * Whether this identity can be opened again after its key leaves this device:
 * the account keeps a backup of it. A session, a link or a binding does not
 * show that, because an account can be signed in while it holds no backup, or
 * the backup of another identity. Without an answer (offline, or the session
 * just ended) a copy on this device decides, because signing out keeps it.
 * `forget` deletes that copy too, so then only the account's own answer counts.
 */
export async function isIdentityBackedUp(
  agentSubject: string,
  { forget = false }: { forget?: boolean } = {},
): Promise<boolean> {
  const isOurs = (backup: { agent_subject: string }) =>
    sameAgent(backup.agent_subject, agentSubject);

  const answer = await withDeadline(
    (async () => {
      if (!(await getManagedAccount())) return undefined;
      const backup = await getRecoverySecret();

      return backup ? isOurs(backup) : undefined;
    })().catch(() => undefined),
    BACKUP_CHECK_MS,
    undefined,
  );

  return answer ?? (!forget && readCachedBackups().some(isOurs));
}

/**
 * End the account session but keep the identity on this device: the account
 * binding goes (the next identity is not shown as linked) and the portal
 * session is closed. For when the account is the stale side, not the key.
 */
export async function endAccountSession(): Promise<void> {
  clearManagedAccountBinding();
  await logoutManagedSession();
}

/**
 * Sign out of the account and this device together: one sign-in, so one
 * sign-out. The account session ends first, so a sign-in that follows cannot
 * have its new cookie cleared by a late logout response; then the identity's
 * key leaves this device. `forget` also drops the device's copy of the
 * encrypted backup, for a shared or borrowed machine. The account binding
 * goes too, so the next identity on this device is not shown as linked.
 *
 * The caller updates what is on screen (agent, drive, route).
 */
export async function signOutEverywhere({
  agentSubject,
  forget = false,
}: { agentSubject?: string; forget?: boolean } = {}): Promise<void> {
  if (forget) {
    forgetCachedRecoverySecret(agentSubject);
    clearResourceOpens(agentSubject);
  }

  await endAccountSession();
  await saveAgentToIDB(undefined);
}

/**
 * Where the account portal may send someone back to after it signed them out
 * through the app: its own origin only, so this route never becomes an open
 * redirect. Undefined for anything else.
 */
export function portalReturnUrl(
  target: string | undefined,
): string | undefined {
  if (!target || !hasManagedApi()) return undefined;

  try {
    const portal = new URL(getManagedApiBase()).origin;
    const url = new URL(target);

    return url.origin === portal ? url.toString() : undefined;
  } catch {
    return undefined;
  }
}

/** Whether this page was opened from the account portal. */
export function cameFromPortal(referrer = document.referrer): boolean {
  if (!referrer || !hasManagedApi()) return false;

  try {
    return new URL(referrer).origin === new URL(getManagedApiBase()).origin;
  } catch {
    return false;
  }
}
