// @wc-ignore-file
import { appBuildingSince, setAppBuilding } from '@tomic/lib';
import type { Store } from '@tomic/react';
import { MadeInChat } from './madeInChat';
import {
  setWebsiteBuilding,
  websiteBuildingSince,
} from '@chunks/Website/websiteModel';

/** Whether the person follows the assistant. Kept per device. */
export const FOLLOW_KEY = 'atomic.ai.follow';

/** Well within `BUILD_STOPPED_AFTER_MS`: a local model can take minutes to
 *  write an app's code, and the app should not look abandoned meanwhile. */
const RENEW_EVERY_MS = 4 * 60_000;

/** What the assistant makes in steps, and how each says it is not finished. */
const KINDS = {
  app: { since: appBuildingSince, mark: setAppBuilding },
  website: { since: websiteBuildingSince, mark: setWebsiteBuilding },
};

type WorkKind = keyof typeof KINDS;

interface WorkItem {
  subject: string;
  drive: string;
  kind: WorkKind;
}

/** What following needs of the page the chat is on. */
export interface FollowHost {
  /** Whether the person wants to follow. */
  enabled: () => boolean;
  isOpen: (subject: string) => boolean;
  /** Opens a resource next to the chat. */
  go: (subject: string) => Promise<unknown>;
  /** Calls back on every navigation, whoever made it. */
  onMove: (callback: () => void) => () => void;
}

/**
 * What the assistant is working on in one chat: which app or website, and
 * whether the person is taken along. It lives as long as the chat does, also
 * when the chat moves from its page to the sidebar (`chatRunRegistry.ts`).
 *
 * This is the one place that decides whether to follow; a tool only says what
 * it works on.
 */
export class ChatWork {
  public readonly made = new MadeInChat();
  private item?: WorkItem;
  /** It was made or changed since the person's last message. */
  private current = false;
  private creating: Promise<unknown> = Promise.resolve();
  /** One write after the other, or an older "still building" could come last. */
  private marking: Promise<unknown> = Promise.resolve();
  private renewing?: ReturnType<typeof setInterval>;
  /** How many navigations of our own are going on. */
  private moving = 0;
  private stopFollowing?: () => void;

  public constructor(
    private store: Store,
    /** Always the page of the component that was mounted last. */
    public host: FollowHost,
  ) {}

  /** The person sent a message, with `context` attached to it. */
  public begin(drive: string, context: string[] = []) {
    this.current = false;
    this.made.newMessage();
    this.pause();
    this.stopFollowing = this.host.onMove(() => {
      if (this.moving === 0) this.pause();
    });

    this.marking = this.marking
      .then(async () => {
        // Asked to finish something that somebody else, or another chat, left.
        for (const subject of context)
          for (const kind of Object.keys(KINDS) as WorkKind[])
            if (await this.isBuilding({ subject, drive, kind }))
              this.item = { subject, drive, kind };
      })
      .catch(() => undefined);
    this.mark(() => Date.now());
    clearInterval(this.renewing);
    this.renewing = setInterval(
      () => this.mark(() => Date.now()),
      RENEW_EVERY_MS,
    );
  }

  /** The reply is over: finished, stopped or failed. */
  public end() {
    clearInterval(this.renewing);
    // What is not ready by now is not being worked on any more.
    this.mark(() => 0);
  }

  /** The assistant is making an app: what the chat works on once it is there. */
  public async making<T extends { app: string }>(
    app: Promise<T>,
    drive: string,
  ): Promise<T> {
    const made = app.then(created => {
      this.worksOn(created.app, drive);

      return created;
    });
    // A tool called in the same breath waits to hear which app it is for.
    this.creating = made.catch(() => undefined);

    return made;
  }

  public worksOn(subject: string, drive: string, kind: WorkKind = 'app') {
    this.item = { subject, drive, kind };
    this.current = true;
    this.open(subject);
  }

  /** The app or website of this chat, as long as it is not finished. */
  public async unfinished(kind: WorkKind): Promise<string | undefined> {
    await this.creating;

    return this.item?.kind === kind && (await this.isBuilding(this.item))
      ? this.item.subject
      : undefined;
  }

  /**
   * Where a new table belongs when nobody says so: under the app this chat is
   * making. That is one it made or changed since the person's last message, or
   * an earlier one that is still not finished.
   */
  public async appForNewTable(): Promise<string | undefined> {
    await this.creating;

    return this.current && this.item?.kind === 'app'
      ? this.item.subject
      : this.unfinished('app');
  }

  /** Takes the person to `subject`, unless they went their own way. */
  public open(subject: string) {
    if (
      !this.stopFollowing ||
      !this.host.enabled() ||
      this.host.isOpen(subject)
    )
      return;

    void this.navigate(() => this.host.go(subject)).catch(() => undefined);
  }

  /** Runs a navigation of the assistant, which is not the person leaving. */
  public async navigate<T>(go: () => Promise<T>): Promise<T> {
    this.moving += 1;

    try {
      return await go();
    } finally {
      this.moving -= 1;
    }
  }

  /** Until the person's next message. */
  private pause() {
    this.stopFollowing?.();
    this.stopFollowing = undefined;
  }

  private mark(since: () => number) {
    this.marking = this.marking
      .then(async () => {
        if (!this.item) return;
        const { subject, drive, kind } = this.item;
        await KINDS[kind].mark(this.store, drive, subject, since());
      })
      .catch(() => undefined);
  }

  private async isBuilding({ subject, drive, kind }: WorkItem) {
    return (await KINDS[kind].since(this.store, drive, subject)) !== undefined;
  }
}
