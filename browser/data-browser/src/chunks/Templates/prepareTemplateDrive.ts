import type { Store } from '@tomic/react';
import { fetchManagedInfo } from '../../helpers/managedServer';
import { getManagedEnrollments } from '../../helpers/managed/enrollmentApi';
import { localAgentIsDisposable } from '../../helpers/managed/reconcile';
import { getManagedAccount } from '../../helpers/managed/session';
import { readManagedAccountBinding } from '../../helpers/managed/binding';
import { prepareDriveSharing } from '../../helpers/managed/prepareDriveSharing';
import { sameOrigin } from '../../helpers/serverUrl';
import { isRunningInTauri } from '../../helpers/tauri';

/**
 * Make the personal drive writable before a new drive is listed in it. Where
 * the new drive itself goes is decided in `helpers/newDrivePlaces.ts`.
 *
 * Only a managed node needs this: it admits enrolled drives only, so a personal
 * drive that is not enrolled is kept on this device. Not in the desktop app,
 * which routes the personal drive to its own node (`desktopDrive.ts`).
 */
export async function prepareTemplateDrive(store: Store): Promise<void> {
  if (isRunningInTauri()) return;
  const serverUrl = store.getServerUrl();
  if (!(await fetchManagedInfo(serverUrl)).managed) return;

  const agent = store.getAgent();
  if (!agent) return; // createDrive reports the missing identity.
  const home = await agent.privateDriveSubject();
  if (store.isUnhostedDrive(home)) return;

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

    return;
  }

  const enrollments = await getManagedEnrollments(true);
  const enrolledHereOrUnknown = enrollments.some(
    enrollment =>
      enrollment.drive_subject === home &&
      enrollment.status !== 'Disabled' &&
      (!enrollment.http_origin ||
        sameOrigin(enrollment.http_origin, serverUrl)),
  );
  if (enrolledHereOrUnknown) return;

  const enrolledElsewhere = enrollments.some(
    enrollment =>
      enrollment.drive_subject === home && enrollment.status !== 'Disabled',
  );
  if (enrolledElsewhere)
    throw new Error(
      'This workspace is hosted on another device. Connect to it before creating a drive.',
    );

  await prepareDriveSharing(store, home, enrollments);
}
