import { useEffect, useEffectEvent, useRef } from 'react';
import toast from 'react-hot-toast';
import { styled } from 'styled-components';
import {
  core,
  dataBrowser,
  StoreEvents,
  useCurrentAgent,
  useStore,
  type Resource,
  type Store,
} from '@tomic/react';
import { AgentAvatar } from '../Presence/AgentAvatar';
import { useRightPanel } from '../RightPanel/RightPanelContext';
import { useFollow } from '../Presence/FollowContext';
import {
  HOST_IN_FRONT_EVENT,
  isEmbedded,
  isInFront,
} from '../../helpers/embedMode';
import { useCurrentSubject } from '../../helpers/useCurrentSubject';
import { useOpenNotification } from './useOpenNotification';
import { notificationHeadline } from './notificationHeadline';
import { parseEntryId } from '@tomic/resource-ui/helpers/chatLog';
import {
  bubbleId,
  classifyMessage,
  entryFacts,
  isCandidate,
  type MessageFacts,
  type MessageNotification,
} from '../../helpers/notifications/messageNotification';
import {
  declineOsNotifications,
  shouldOfferOsNotifications,
  showOsNotification,
  turnOnOsNotifications,
} from '../../helpers/notifications/osNotifications';
import { Button } from '@tomic/ui/components/Button';
import { ToastBody, ToastCard, ToastText, ToastTitle } from './toastStyles';
import {
  ACCESS_GRANTED,
  markReadAbout,
  recordNotification,
  type NotificationKind,
} from '../../helpers/notifications/inbox';
import { fetchShares, type Share } from '../../helpers/notifications/shares';
import { openShared } from '../../helpers/inviteHostDrive';
import { actorName } from '../../helpers/notifications/actorName';
import { itemName } from '../../helpers/notifications/withoutIds';
import { usePrivateDrive } from '../../hooks/usePrivateDrive';
import { usePrivateDriveList } from '../../hooks/usePrivateDriveList';

const TEXT_MAX = 140;

/** Messages created before the app started are backlog, not news. */
const APP_STARTED = Date.now();

/**
 * Entries announced (or ruled out) in this page load. Outside the component:
 * a remount used to start from an empty set and announce every entry again.
 */
const handledEntries = new Set<string>();

/** Shares that are in the Inbox: whose, and the commit. */
const handledShares = new Set<string>();

const ASK_SHARES_MS = 60_000;

type Shown = Pick<MessageNotification, 'target' | 'author' | 'openComments'> & {
  kind: NotificationKind;
};

function factsOf(resource: Resource): MessageFacts {
  const stable = resource.stable;

  const str = (prop: string) => {
    const v = stable.get(prop);

    return typeof v === 'string' ? v : undefined;
  };

  return {
    subject: stable.subject,
    isA: (stable.get(core.properties.isA) as string[] | undefined) ?? [],
    createdAt: stable.getCreatedAt(),
    createdBy: stable.getCreatedBy(),
    parent: str(core.properties.parent),
    about: str(dataBrowser.properties.about),
    replyTo: str(dataBrowser.properties.replyTo),
  };
}

async function loadAll(store: Store, subjects: (string | undefined)[]) {
  const loaded = new Map<string, Resource>();
  await Promise.all(
    subjects.map(async s => {
      if (!s) return;
      const r = await store.getResource(s);
      if (!r.error) loaded.set(s, r);
    }),
  );

  return loaded;
}

/**
 * Tells you about new chat messages, comments on things you made and replies
 * to you, while the app is open. A toast when you're looking at the app, an
 * OS notification when you aren't (another tab, window or app), and nothing
 * when you're already looking at the conversation. Only messages created
 * after the app started count: the backlog is not news. What others shared with
 * you goes in the Inbox too, whenever that was. In the page inside the
 * Flutter app it only keeps what is on screen as read. Renders nothing.
 */
export function MessageNotifier(): null {
  const store = useStore();
  const [agent] = useCurrentAgent();
  const [currentSubject] = useCurrentSubject();
  const { activePanel, selectedMeeting } = useRightPanel();
  const { followedSession, activeMeeting } = useFollow();
  // The meeting chat in the right panel, when it is open (as the panel picks it).
  const panelChat =
    activePanel === 'followSession'
      ? (selectedMeeting ?? followedSession ?? activeMeeting)
      : undefined;
  const openTarget = useOpenNotification();
  const { privateDrive } = usePrivateDrive();
  const [sharedWithMe] = usePrivateDriveList(core.properties.sharedWithMe);

  // Toasts on screen by target, so a newer message replaces the older bubble
  // and opening the meeting panel can take them away.
  const shown = useRef(new Map<string, string>());
  const bubbleCount = useRef(0);
  const meetingPanelOpen = activePanel === 'followSession';

  useEffect(() => {
    if (!meetingPanelOpen) return;

    shown.current.forEach(id => toast.dismiss(id));
    shown.current.clear();
  }, [meetingPanelOpen]);
  // Announced while away, with system notifications not decided yet.
  const missed = useRef(0);
  // Inbox writes still in flight, per target, so reading waits for them.
  const recording = useRef(new Map<string, Promise<unknown>>());

  const readAbout = useEffectEvent((target: string, upTo = Date.now()) => {
    if (!privateDrive) return;

    const pending = recording.current.get(target) ?? Promise.resolve();

    void pending
      .then(() => markReadAbout(store, privateDrive, target, upTo))
      .catch(e => console.error('Could not mark notifications read:', e));
  });

  const open = useEffectEvent((n: Shown) => {
    void openTarget(n.target, {
      comments: n.openComments,
      onOpen: () => {
        readAbout(n.target);

        if (n.kind === ACCESS_GRANTED) {
          void openShared(store, n.target).catch(() =>
            toast.error('Could not add this to Shared with me.'),
          );
        }
      },
    });
  });

  // Opening something reads what the Inbox says about it, and so does coming
  // back to the window while it is still open: what arrived while you were
  // away was announced by the OS, and is on screen now.
  useEffect(() => {
    if (!currentSubject) return;

    readAbout(currentSubject);

    const onReturn = () => {
      if (isInFront()) readAbout(currentSubject);
    };

    window.addEventListener('focus', onReturn);
    window.addEventListener(HOST_IN_FRONT_EVENT, onReturn);
    document.addEventListener('visibilitychange', onReturn);

    return () => {
      window.removeEventListener(HOST_IN_FRONT_EVENT, onReturn);
      window.removeEventListener('focus', onReturn);
      document.removeEventListener('visibilitychange', onReturn);
    };
  }, [currentSubject]);

  // Back after missing something: offer system notifications, once. A
  // checkbox in Settings alone meant nobody turned them on, so everything
  // that arrived while the app was in the background went unannounced.
  useEffect(() => {
    const onReturn = () => {
      if (document.hidden || !document.hasFocus() || missed.current === 0) {
        return;
      }

      const count = missed.current;
      missed.current = 0;

      if (!shouldOfferOsNotifications()) return;

      toast.custom(
        t => (
          <OfferCard role='status'>
            <ToastTitle as='p'>
              {count === 1
                ? 'You missed a message while you were away'
                : `You missed ${count} messages while you were away`}
            </ToastTitle>
            <ToastText as='p'>
              Show new messages as system notifications on this device?
            </ToastText>
            <OfferButtons>
              <Button
                onClick={() => {
                  toast.dismiss(t.id);
                  void turnOnOsNotifications();
                }}
              >
                Turn on
              </Button>
              <Button
                subtle
                onClick={() => {
                  toast.dismiss(t.id);
                  declineOsNotifications();
                }}
              >
                Not now
              </Button>
            </OfferButtons>
          </OfferCard>
        ),
        { duration: Infinity, id: 'offer-os-notifications' },
      );
    };

    window.addEventListener('focus', onReturn);
    document.addEventListener('visibilitychange', onReturn);

    return () => {
      window.removeEventListener('focus', onReturn);
      document.removeEventListener('visibilitychange', onReturn);
    };
  }, []);

  const isLookingAt = useEffectEvent((n: MessageNotification) => {
    if (!isInFront()) return false;

    // The meeting chat is open beside the page: its messages are on screen
    // whatever the page is.
    if (
      panelChat &&
      store.normalizeSubject(panelChat) === store.normalizeSubject(n.target)
    ) {
      return true;
    }

    if (!currentSubject) return false;

    if (
      store.normalizeSubject(currentSubject) !==
      store.normalizeSubject(n.target)
    ) {
      return false;
    }

    return !n.openComments || activePanel === 'comments';
  });

  /** A toast, or a system notification when the person is elsewhere. */
  const show = useEffectEvent((n: Shown, title: string, body: string) => {
    if (!document.hidden && document.hasFocus()) {
      // The meeting panel covers or crowds the page and has its own chat
      // open; a bubble over its message box is noise. Still in the Inbox.
      if (meetingPanelOpen) return;

      // A fresh id each time: react-hot-toast keeps a re-used id's `dismissed`
      // flag and removes the id a second after its last dismissal, so a
      // message right after the previous bubble closed vanished at once.
      const previous = shown.current.get(n.target);
      if (previous) toast.dismiss(previous);

      const id = [bubbleId(n.target), bubbleCount.current++].join(':');
      shown.current.set(n.target, id);
      toast.custom(
        t => (
          <ToastCard
            type='button'
            onClick={() => {
              open(n);
              toast.dismiss(t.id);
            }}
          >
            <AgentAvatar agentSubject={n.author} size='1.8rem' />
            <ToastBody>
              <ToastTitle>{title}</ToastTitle>
              {body && <ToastText>{body}</ToastText>}
            </ToastBody>
          </ToastCard>
        ),
        { duration: 6000, id },
      );

      return;
    }

    if (shouldOfferOsNotifications()) missed.current += 1;

    showOsNotification({
      title,
      body,
      tag: bubbleId(n.target),
      onClick: () => open(n),
    });
  });

  const announce = useEffectEvent(
    async (facts: MessageFacts, text: string): Promise<void> => {
      const subject = facts.subject;
      const ctx = { me: agent?.subject, since: APP_STARTED };

      // Replies can point at an entry; its author is on the entry's page.
      const replyPage = facts.replyTo && parseEntryId(facts.replyTo)?.page;
      const related = await loadAll(store, [
        facts.parent,
        facts.about,
        replyPage || facts.replyTo,
        facts.createdBy,
      ]);
      const n = classifyMessage(facts, {
        ...ctx,
        classesOf: s =>
          related.get(s)?.get(core.properties.isA) as string[] | undefined,
        isUnhosted: s => store.isUnhostedSubject(s),
        creatorOf: s => {
          const entry = parseEntryId(s);

          return entry
            ? related.get(entry.page)?.getChatLogEntry(entry.key)?.a
            : related.get(s)?.getCreatedBy();
        },
      });

      if (!n) return;

      const seen = isLookingAt(n);

      if (seen) {
        // Another open device may still record it; read that copy too.
        const seenAt = Date.now();
        setTimeout(() => readAbout(n.target, seenAt), 3000);
      }

      // What was addressed to you is recorded as read when you saw it, or a
      // phone that looks later finds it missing and tells it as new. Else the
      // Flutter app tells and keeps the news itself (`host/news.rs`), and
      // leaves plain chat messages out of the Inbox.
      if (seen ? n.kind === 'chat' : isEmbedded()) return;

      const authorName =
        actorName(related.get(n.author)?.title, n.author) ?? 'Someone';
      const targetTitle =
        itemName(related.get(n.target)?.title, n.target) ??
        /* @wc-include */ 'an item';
      const title =
        notificationHeadline(n.kind, authorName, targetTitle) ?? authorName;
      const body =
        text.length > TEXT_MAX ? `${text.slice(0, TEXT_MAX)}…` : text;

      if (privateDrive) {
        const before = recording.current.get(n.target);
        const record = recordNotification(store, privateDrive, {
          source: subject,
          about: n.target,
          kind: n.kind,
          actor: n.author,
          title,
          body,
          occurredAt: facts.createdAt ?? Date.now(),
          read: seen,
        }).catch(e => console.error('Could not add to the inbox:', e));
        const all = Promise.all([before, record]);
        recording.current.set(n.target, all);
        void all.then(() => {
          if (recording.current.get(n.target) === all) {
            recording.current.delete(n.target);
          }
        });
      }

      if (!seen) show(n, title, body);
    },
  );

  const onUpdate = useEffectEvent(async (resource: Resource) => {
    const subject = resource.stable.subject;
    const ctx = { me: agent?.subject, since: APP_STARTED };
    const classes =
      (resource.stable.get(core.properties.isA) as string[] | undefined) ?? [];

    // A page of a chat log: its entries are the messages. Every update asks
    // about all of them; the ones already handled (and edits of those) are
    // skipped.
    if (classes.includes(dataBrowser.classes.chatLog)) {
      const page = resource.stable;

      // Nobody but you writes in an unhosted drive: what is said there is
      // not news, and never belongs in the Inbox of a real account.
      if (store.isUnhostedSubject(page.subject)) return;

      for (const { key, entry } of page.listChatLogEntries()) {
        const facts = entryFacts(page.subject, factsOf(page), key, entry);

        if (handledEntries.has(facts.subject)) continue;

        // Not decidable yet: the page's own metadata hasn't arrived.
        if (isCandidate(facts, ctx) === undefined) continue;

        handledEntries.add(facts.subject);

        if (isCandidate(facts, ctx)) await announce(facts, entry.t);
      }

      return;
    }

    if (handledEntries.has(subject)) return;

    const facts = factsOf(resource);
    const candidate = isCandidate(facts, ctx);

    // Not decidable yet: its genesis hasn't arrived. A later update will ask again.
    if (candidate === undefined) return;

    handledEntries.add(subject);

    if (!candidate) return;

    await announce(
      facts,
      (resource.stable.get(core.properties.description) as
        | string
        | undefined) ?? '',
    );
  });

  const onShare = useEffectEvent(async (share: Share, home: string) => {
    const by = await store.getResource(share.by);
    const who = actorName(by.title, share.by) ?? 'Someone';
    const what = itemName(share.name, share.subject);
    const title =
      notificationHeadline(
        ACCESS_GRANTED,
        who,
        what ?? /* @wc-include */ 'an item',
      ) ?? who;

    await recordNotification(store, home, {
      source: share.commit,
      about: share.subject,
      kind: ACCESS_GRANTED,
      actor: share.by,
      title,
      body: what ?? '',
      occurredAt: share.at,
    });

    // What was shared while the app was closed is only in the Inbox.
    if (share.at < APP_STARTED) return;

    show(
      {
        target: share.subject,
        author: share.by,
        openComments: false,
        kind: ACCESS_GRANTED,
      },
      title,
      '',
    );
  });

  // What others shared with you, as often as the server is asked for your
  // conversations. The Flutter app asks itself.
  useEffect(() => {
    if (!privateDrive || isEmbedded()) return;

    let asking = false;

    const refresh = async () => {
      if (asking) return;
      asking = true;

      try {
        for (const share of await fetchShares(store, privateDrive)) {
          const handled = `${privateDrive} ${share.commit}`;
          if (handledShares.has(handled)) continue;
          handledShares.add(handled);
          await onShare(share, privateDrive).catch(e => {
            handledShares.delete(handled);
            console.error('Could not add a share to the inbox:', e);
          });
        }
      } finally {
        asking = false;
      }
    };

    const timer = setInterval(refresh, ASK_SHARES_MS);
    window.addEventListener('focus', refresh);
    window.addEventListener('online', refresh);
    const offConnection = store.on(StoreEvents.ConnectionChanged, connected => {
      if (connected) void refresh();
    });
    void refresh();

    return () => {
      clearInterval(timer);
      window.removeEventListener('focus', refresh);
      window.removeEventListener('online', refresh);
      offConnection();
    };
  }, [store, privateDrive]);

  // Things shared with you out of drives you can't open are only delivered to
  // a subscription on the thing itself; the open drive's subscription never
  // covers them. Hold one for as long as the app runs, not only while the
  // sidebar happens to show the item, or a shared chat stays silent.
  useEffect(() => {
    const unsubscribers = sharedWithMe.map(subject =>
      store.subscribeLive(subject),
    );

    return () => unsubscribers.forEach(unsubscribe => unsubscribe());
  }, [store, sharedWithMe]);

  useEffect(
    () =>
      store.on(StoreEvents.ResourceUpdated, resource => {
        void onUpdate(resource).catch(e =>
          console.error('Could not show a notification:', e),
        );
      }),
    [store],
  );

  return null;
}

const OfferCard = styled.div`
  display: flex;
  flex-direction: column;
  gap: 0.4rem;
  max-width: 22rem;
  padding: 0.8rem;
  border: 1px solid ${p => p.theme.colors.bg2};
  border-radius: ${p => p.theme.radius};
  background: ${p => p.theme.colors.bg};
  box-shadow: ${p => p.theme.boxShadowSoft};
  color: ${p => p.theme.colors.text};

  & p {
    margin: 0;
    white-space: normal;
  }
`;

const OfferButtons = styled.div`
  display: flex;
  gap: 0.5rem;
  margin-top: 0.2rem;
`;
