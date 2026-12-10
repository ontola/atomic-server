import type { Store } from '@tomic/react';
import { fetchManagedInfo } from '../../helpers/managedServer';
import { getManagedEnrollments } from '../../helpers/managed/enrollmentApi';
import { localAgentIsDisposable } from '../../helpers/managed/reconcile';
import { getManagedAccount } from '../../helpers/managed/session';
import { readManagedAccountBinding } from '../../helpers/managed/binding';
import { prepareDriveSharing } from '../../helpers/managed/prepareDriveSharing';
import { isOriginWithoutNode } from '../../helpers/originNode';
import { sameOrigin } from '../../helpers/serverUrl';

/**
 * Prepare for adding a new drive, and say whether it must stay on this device.
 *
 * Only a managed node (which admits enrolled drives only) or an origin without
 * a node cannot host it. An open node, such as the desktop app's embedded one,
 * does, even when the build names an account service: the drive syncs. For a
 * browser-only drive the home index is made writable locally first.
 */
export async function prepareTemplateDrive(store: Store): Promise<boolean> {
  const serverUrl = store.getServerUrl();
  const deadline = AbortSignal.timeout(10_000);
  const info = await fetchManagedInfo(serverUrl, deadline);
  // A stalled node has not told us whether it accepts new drives. Stop before
  // writing anything so retrying is safe.
  if (deadline.aborted)
    throw new Error(
      'The server did not respond. Try creating the drive again.',
    );

  const stayLocal = info.managed || isOriginWithoutNode(serverUrl);
  if (!info.managed) return stayLocal;

  const agent = store.getAgent();
  if (!agent) return stayLocal; // createDrive reports the missing identity.
  const home = await agent.privateDriveSubject();
  if (store.isUnhostedDrive(home)) return stayLocal;

  // A guest (started with Get started, before any sign-in) has no account,
  // so nothing can be hosted for it, and asking the control plane only fails
  // with "Sign in". Its home was never on the
  // server either (only a real signup creates one there), so there is no
  // server copy to verify against: asking the node for its inventory just
  // times out. Its home lives on this device only. A real account without a
  // session still has to sign in: its home may be hosted.
  // Get started now gives a guest a home too, so "no workspace" no longer
  // tells a guest from an account. What does is that nothing on this device was
  // ever linked to an account: no binding either.
  if (
    agent.subject &&
    !(await getManagedAccount()) &&
    ((await localAgentIsDisposable(store, agent.subject)) ||
      !readManagedAccountBinding())
  ) {
    store.registerUnhostedDrive(home);

    return stayLocal;
  }

  const enrollments = await getManagedEnrollments(true);
  const enrolledHereOrUnknown = enrollments.some(
    enrollment =>
      enrollment.drive_subject === home &&
      enrollment.status !== 'Disabled' &&
      (!enrollment.http_origin ||
        sameOrigin(enrollment.http_origin, serverUrl)),
  );
  if (enrolledHereOrUnknown) return stayLocal;

  const enrolledElsewhere = enrollments.some(
    enrollment =>
      enrollment.drive_subject === home && enrollment.status !== 'Disabled',
  );
  if (enrolledElsewhere)
    throw new Error(
      'This workspace is hosted on another device. Connect to it before creating a drive.',
    );

  await prepareDriveSharing(store, home, enrollments);

  return stayLocal;
}
