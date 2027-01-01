// @wc-ignore-file
import { canonicalizeScheme, readDriveOrigins, type Store } from '@tomic/lib';
import {
  publicNodeOrigin,
  serverServesGenesis,
  verifiedDriveOrigin,
} from '../discoverHomeServer';
import { isOriginWithoutNode } from '../originNode';
import { serverURLStorage } from '../serverURLStorage';
import { getManagedApiBase, hasManagedApi } from './api';
import { directoryHost } from './desktopDrive';
import {
  getManagedEnrollments,
  type ManagedEnrollmentSummary,
} from './enrollmentApi';
import { enrolledDriveOrigin } from './reconcile';
import { getManagedAccount } from './session';

/**
 * Where a drive lives that came from another device of the same person.
 *
 * That device does not say so, and a drive marked unhosted here by mistake
 * never syncs with its server again. So an arrival marks nothing. Such a drive
 * opens, and edits are stored here and reach the other devices, but they also
 * stay queued for a server. Only when everything that can know a server says
 * there is none is it marked. No answer is not such an answer.
 */

const ENROLLMENTS_TTL_MS = 60_000;
let enrollments:
  | {
      agent?: string;
      at: number;
      list: Promise<ManagedEnrollmentSummary[] | undefined>;
    }
  | undefined;

/** The account's Cloud Server list, empty when signed out and undefined when
 * it could not be read. One request for many drives. */
function accountEnrollments(agent: string | undefined) {
  if (
    enrollments &&
    enrollments.agent === agent &&
    Date.now() - enrollments.at < ENROLLMENTS_TTL_MS
  )
    return enrollments.list;

  const list = getManagedAccount()
    .then(account => (account ? getManagedEnrollments(true) : []))
    .catch(() => undefined);
  enrollments = { agent, at: Date.now(), list };

  return list;
}

/** Whether the person's own account has `drive` on a Cloud Server, so that it
 * does not have to come from another device. False when that is not known. */
export async function accountHostsDrive(
  agent: string | undefined,
  drive: string,
): Promise<boolean> {
  return !!enrolledDriveOrigin((await accountEnrollments(agent)) ?? [], drive);
}

/** The server of `drive`, `'none'` when it has none, and undefined when that
 * is not certain. */
async function findDriveServer(
  agent: string | undefined,
  drive: string,
): Promise<string | undefined> {
  const list = await accountEnrollments(agent);
  if (!list) return undefined;
  const enrolled = enrolledDriveOrigin(list, drive);
  if (enrolled) return enrolled;

  if (
    list.some(
      e =>
        canonicalizeScheme(e.drive_subject) === canonicalizeScheme(drive) &&
        e.status !== 'Disabled',
    )
  )
    return undefined;

  // A drive on someone else's Cloud Server is not in the account.
  const listed = hasManagedApi()
    ? await directoryHost(getManagedApiBase(), drive)
    : undefined;
  if (listed) return listed.origin;

  // A server of one's own only announces itself.
  const announced = await readDriveOrigins(drive);
  if (!announced.length) return 'none';

  return verifiedDriveOrigin(drive, undefined, {
    resolveOrigins: async () => announced.map(publicNodeOrigin),
    verifyGenesis: (origin, subject) => serverServesGenesis(origin, subject),
  });
}

const ASK_AGAIN_MS = 60_000;
const askedAt = new WeakMap<Store, Map<string, number>>();

/**
 * Finds out where the drive in view lives, when it is one of the person's
 * `own` drives that is here and nothing is known about that. Never asks about
 * a drive that is not in view: the list of drives is nobody's business.
 */
export async function settleDriveInView(
  store: Store,
  own: (drive: string) => boolean,
): Promise<void> {
  // Elsewhere the server in use answers for the drive.
  if (!isOriginWithoutNode(store.getServerUrl())) return;
  const agent = store.getAgent();
  const drive = store.getDrive();
  if (!agent || !drive || !own(canonicalizeScheme(drive))) return;

  const open = () =>
    store.getAgent() === agent &&
    store.getDrive() === drive &&
    isOriginWithoutNode(store.getServerUrl()) &&
    !store.isUnhostedDrive(drive) &&
    !store.getKnownDriveServer(drive);
  if (!open()) return;

  const asked = askedAt.get(store) ?? new Map<string, number>();
  askedAt.set(store, asked);
  const key = `${agent.subject} ${canonicalizeScheme(drive)}`;
  if (Date.now() - (asked.get(key) ?? 0) < ASK_AGAIN_MS) return;
  asked.set(key, Date.now());

  const found = await findDriveServer(agent.subject, drive).catch(
    () => undefined,
  );
  // The person may have chosen a server while we were asking.
  if (!found || !open()) return;

  if (found === 'none') {
    store.registerUnhostedDrive(drive);

    return;
  }

  store.setDriveServer(drive, found);
  store.setServerUrl(found);
  if (!serverURLStorage.wasExplicitlyChosen())
    serverURLStorage.set(found, false);
}
