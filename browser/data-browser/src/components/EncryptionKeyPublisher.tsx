import { useEffect } from 'react';
import { RequestCancelledError, SaveQueuedError, useStore } from '@tomic/react';
import { useSettings } from '../helpers/AppSettings';
import { ensureEncryptionKey } from '../helpers/conversations/conversations';

/**
 * Publishes the signed-in agent's `encryptionKey` once per session, so others
 * can start an encrypted conversation with them. Renders nothing. Someone who
 * never opens the app has no key, and the app says so to whoever tries to
 * message them.
 */
export function EncryptionKeyPublisher() {
  const store = useStore();
  const { agent } = useSettings();

  useEffect(() => {
    if (!agent?.subject || store.isLocalOnlySubject(agent.subject)) return;

    let cancelled = false;
    let retries = 0;
    let timer: ReturnType<typeof setTimeout>;
    const current = () =>
      !cancelled && store.getAgent()?.subject === agent.subject;

    const publish = async () => {
      if (!current()) return;

      try {
        // Unlike reads, publication needs the complete durable queue. This
        // wait is bounded and does not hold up the first screen.
        await store.outbox.whenHydrated(52_000);
        if (!current()) return;
        await ensureEncryptionKey(store, agent);
      } catch (error) {
        // A superseded identity must neither publish through its successor
        // nor report an error for a continuation its owner cancelled.
        if (!current()) return;

        if (
          (error instanceof RequestCancelledError ||
            error instanceof SaveQueuedError) &&
          retries < 3
        ) {
          retries = retries + 1;
          timer = setTimeout(() => void publish(), 500);
        } else {
          console.warn('Could not publish the encryption key:', error);
        }
      }
    };

    const online = () => void publish();

    // Not on the boot path: the first screen needs the network more. Offline
    // it would only fail on the chunks it imports, so wait for the network.
    timer = setTimeout(() => {
      if (navigator.onLine === false) {
        window.addEventListener('online', online, { once: true });
      } else {
        void publish();
      }
    }, 2000);

    return () => {
      cancelled = true;
      clearTimeout(timer);
      window.removeEventListener('online', online);
    };
  }, [store, agent]);

  return null;
}
