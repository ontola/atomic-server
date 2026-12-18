import { type Store } from '@tomic/react';
import { preferencesSchema } from '@tomic/lib';
import { TEMPLATE_CATALOG } from '../chunks/Templates/catalog';
import { planTemplate } from '../chunks/Templates/model';
import { welcomeTemplate } from '../chunks/Templates/welcome';
import { onboardingKeys } from '../hooks/useOnboardingProgress';
import type { WelcomeTable } from './tasks/onboardingBoard';

/** One-shot invitation for this new identity. A remembered Welcome drive
 * alone must never start writing assignments into an existing account. */
export const newWelcomeDrive = new WeakMap<Store, WelcomeTable>();

/**
 * Build the "Welcome to Atomic" drive for the agent that just started, as a
 * real drive made like one from the gallery. `unhosted` follows the personal
 * drive, so an identity that stays on this device keeps its welcome drive
 * there too and a later sign-in can still bring it along.
 *
 * Returns the drive, to open on its page, and the Welcome document in it.
 */
export async function startWelcomeDrive(
  store: Store,
  personalDrive: string,
): Promise<{ drive: string; landing: string }> {
  const { instantiateTemplate } =
    await import('../chunks/Templates/instantiate');
  // Built now, so the title, names and text are in the current language.
  // The actual practice assignments will fill Tasks. No unrelated examples.
  const plan = planTemplate(welcomeTemplate(), TEMPLATE_CATALOG);
  const drive = await store.createDrive(plan.title, {
    personal: false,
    unhosted: store.isUnhostedDrive(personalDrive),
  });
  const { subjects } = await instantiateTemplate(store, plan, {
    parent: drive.subject,
    drive: drive.subject,
  });

  await store.notifyResourceManuallyCreated(drive);
  // The notification also tells a mounting title to open its editor with the
  // placeholder selected, which is right after "New drive" but too eager for
  // someone just arriving. Other listeners (collections, backup) already ran.
  store.consumeRecentlyCreated(drive.subject);

  // Remembered so task progress can tell it from a project drive
  // after it is renamed: on the personal drive, so every device knows, and
  // locally as the fallback if that write fails.
  try {
    const home = await store.getResource(personalDrive);

    await home.set(preferencesSchema.properties.welcomeDrive, drive.subject);
    await home.save();
  } catch {
    /* The local copy below is then moved onto the drive by the next load. */
  }

  try {
    localStorage.setItem(
      onboardingKeys.welcomeDrive(store.getAgent()?.subject),
      JSON.stringify(drive.subject),
    );
  } catch {
    /* The server preference is the primary copy. */
  }

  newWelcomeDrive.set(store, {
    drive: drive.subject,
    table: subjects['project-tasks/table'],
    document: subjects.welcome,
  });

  return { drive: drive.subject, landing: subjects.welcome };
}
