import { core, type Store } from '@tomic/lib';
import {
  askDriveServer,
  type DriveServerQuestion,
} from '../components/DriveServerQuestion/driveServerQuestionState';
import { isOriginWithoutNode } from './originNode';
import { serverURLStorage } from './serverURLStorage';

/** What the copy on this device calls the drive. Read without loading it into
 * the store, where the server's refusal may stand. */
async function driveNameHere(
  store: DriveNameStore,
  drive: string,
): Promise<string | undefined> {
  const shown = store.resources
    .get(store.normalizeSubject(drive))
    ?.get(core.properties.name);
  if (shown) return shown;

  try {
    const copy = await store.getClientDb()?.getResource(drive);
    const name = copy && JSON.parse(copy)[core.properties.name];

    return typeof name === 'string' ? name : undefined;
  } catch {
    return undefined;
  }
}

export type DriveNameStore = Pick<
  Store,
  'resources' | 'normalizeSubject' | 'getClientDb'
>;

/** A server this device has used, or the one that serves the app. */
export const isKnownServer = (origin: string): boolean =>
  serverURLStorage.getKnownServers().includes(origin) ||
  (origin === globalThis.location?.origin && !isOriginWithoutNode(origin));

/**
 * Whether a server that only the public record of a drive names may be used
 * for it: `known` without a question, else what the person says. Until this
 * resolves to `known` or `yes`, that server gets no signed request and nothing
 * is stored. A "no" is remembered, so it is only asked again with `askAgain`.
 */
export async function agreeToDriveServer(
  store: DriveNameStore,
  question: Omit<DriveServerQuestion, 'name'>,
  { askAgain, signal }: { askAgain?: boolean; signal?: AbortSignal } = {},
): Promise<'known' | 'yes' | 'no'> {
  const { agent, drive, found } = question;
  if (isKnownServer(found)) return 'known';
  if (!askAgain && serverURLStorage.getDeclined(agent, drive).includes(found))
    return 'no';

  const name = await driveNameHere(store, drive);
  const answer = await askDriveServer({ ...question, name }, signal);
  if (answer === 'no') serverURLStorage.decline(agent, drive, found);

  return answer === 'yes' ? 'yes' : 'no';
}
