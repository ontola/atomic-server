import { ai, type Ai, type Resource, type Store } from '@tomic/react';

/**
 * The chat that was open before a reload. Rejects when it is gone or cannot be
 * read. Right after a start nothing says which drive it is in, so a personal
 * drive on another server than the open one is named here.
 */
export async function readReopenedChat(
  store: Store,
  subject: string,
  personalDrive: string | undefined,
): Promise<Resource<Ai.AiChat>> {
  const elsewhere =
    !!personalDrive &&
    store.getServerUrl(personalDrive) !== store.getServerUrl();
  const chat = elsewhere
    ? await store.fetchResourceFromServer<Ai.AiChat>(subject, {
        drive: personalDrive,
      })
    : await store.getResource<Ai.AiChat>(subject);

  if (chat.error) throw chat.error;

  if (!chat.hasClasses(ai.classes.aiChat))
    throw new Error(/* @wc-ignore */ 'Not an AI chat');

  return chat;
}
