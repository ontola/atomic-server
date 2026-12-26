import { isAgentSubject, server } from '@tomic/lib';

/**
 * Is it a profile picture: a File whose `about` is an agent? It is kept in a
 * drive, but lists of the drive's own files leave it out.
 */
export const isProfilePicture = (
  classes: readonly string[],
  about?: string | null,
): boolean =>
  !!about && isAgentSubject(about) && classes.includes(server.classes.file);
