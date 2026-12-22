import { sameDrive } from './driveSubjects';

/**
 * Whether a subject is the agent's own home drive.
 *
 * ## Naming
 *
 * Users read **personal drive**, everywhere, with no second name for it — a
 * person who meets "personal drive" in one screen and "private drive" in
 * another has to work out whether they are the same thing. "Private" also
 * suggested "a drive I have not shared yet", which any drive can be.
 *
 * The data says personal too: an Agent carries
 * `https://atomicdata.dev/properties/personalDrive`. Identifiers in the code
 * still say `privateDrive`; renaming them is a code-only cleanup, never a
 * reason to rename stored property subjects.
 *
 * Kept apart from the hook that feeds it so it can be read and tested on its
 * own — importing the hook pulls in the provider tree, and this is a
 * comparison of two strings.
 *
 * While the answer is still unknown it says no rather than maybe. A title that
 * is briefly uneditable, or a warning that appears on an ordinary drive and
 * then vanishes, teaches people to ignore both.
 */
export function isPrivateDrive(
  subject: string | undefined,
  privateDrive: string | undefined,
  loading: boolean,
): boolean {
  if (loading || !privateDrive || !subject) {
    return false;
  }

  return sameDrive(subject, privateDrive);
}
