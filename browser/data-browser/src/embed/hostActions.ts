import type { NativeChannel } from '@tomic/lib';
import type { ResourceUsage } from '../helpers/storageMap';

let host: NativeChannel | undefined;

/** The channel to the app the page runs in (not set outside the app). */
export function setActionsHost(channel: NativeChannel | undefined) {
  host = channel;
  clearTimeout(shownTimer);
  shownTimer = undefined;
  lastShown = undefined;
}

/**
 * What the app can show natively instead of the page: the subject of the
 * resource's class (`dataBrowser.classes.chatroom`), which the app matches
 * exactly.
 */
export type NativeKind = string;

/**
 * Asks the app to open `subject` in its own native screen of that kind (the
 * chat of a meeting or chat room). Resolves true when the app did, false when
 * it has no such screen, does not know the call (an older app, the desktop
 * mock) or there is no app: then the page shows the resource itself.
 */
export async function openNative(
  kind: NativeKind,
  subject: string,
  title = '',
): Promise<boolean> {
  if (!host) return false;

  try {
    return (await host.call('openNative', [kind, subject, title])) === true;
  } catch {
    return false;
  }
}

/**
 * Asks the app to open its assistant on a new chat that starts with `prompt`
 * (the "Fix it" of an app that hit an error), with `subject` as the resource
 * it is about. Resolves true when the app did, false when it has no
 * assistant, does not know the call (an older app, the desktop mock) or there
 * is no app: then the page has to ask the assistant itself.
 */
export async function askAssistant(
  prompt: string,
  subject: string,
): Promise<boolean> {
  if (!host) return false;

  try {
    return (await host.call('askAssistant', [prompt, subject])) === true;
  } catch {
    return false;
  }
}

/**
 * Asks the app to open the part of it a practice task teaches (`step` of the
 * getting started board): the profile, a new table, the messages. Resolves
 * false when it has no place for that step, does not know the call or there
 * is no app: then the page shows the task itself.
 */
export async function openPractice(
  step: string,
  task: string,
  drive: string,
): Promise<boolean> {
  if (!host) return false;

  try {
    return (await host.call('openPractice', [step, task, drive])) === true;
  } catch {
    return false;
  }
}

/**
 * An invite link for `target`, made by the app: the page has no server of its
 * own to point a link at, and cannot sign one. When `drive` is on no server
 * the link meets the app itself. Rejects with the reason when there can be no
 * link.
 */
export async function createInviteLinkOnHost(
  target: string,
  drive: string,
  write: boolean,
  maxUsages?: number,
): Promise<string> {
  const link = await host?.call('createInviteLink', [
    target,
    drive,
    write,
    maxUsages ?? null,
  ]);
  if (typeof link !== 'string') throw new Error('Could not make a link.');

  return link;
}

/**
 * Whether people reach `drive` through a server, or (false) only through a
 * device that has it open. True when the app does not know the call: then
 * nothing is said about it.
 */
export async function driveIsOnServer(drive: string): Promise<boolean> {
  try {
    return (await host?.call('driveOnServer', [drive])) !== false;
  } catch {
    return true;
  }
}

/** Whether a server takes a new drive from this person, or did not say. */
export type ServerAnswer = 'open' | 'closed' | 'silent';

/**
 * The servers the app knows, with whether each takes a new drive, and the one
 * it is connected to. The page cannot ask them itself. Null when there is no
 * app or it does not know the call: then a new drive stays on the device.
 */
export async function newDriveServersOnHost(): Promise<{
  servers: { url: string; answer: ServerAnswer }[];
  inUse?: string;
} | null> {
  if (!host) return null;

  try {
    const found = (await host.call('newDriveServers', [])) as {
      servers?: { url: string; answer: ServerAnswer }[];
      inUse?: string | null;
    } | null;

    return Array.isArray(found?.servers)
      ? { servers: found.servers, inUse: found.inUse ?? undefined }
      : null;
  } catch {
    return null;
  }
}

/**
 * Has the app copy `drive`, which it holds, to `server`. Resolves once that
 * server has the whole drive, and rejects with the reason when it does not.
 */
export async function putDriveOnServer(
  drive: string,
  server: string,
): Promise<void> {
  if ((await host?.call('putDriveOnServer', [drive, server])) !== true)
    throw new Error('The app could not put the drive there.');
}

/**
 * Whether a watch connected to this phone could get the watch app: it lacks it,
 * and the person did not hide the offer. False when there is no app, or it does
 * not know the call (an older app, the desktop mock).
 */
export async function watchNeedsApp(): Promise<boolean> {
  try {
    return (await host?.call('watchNeedsApp', [])) === true;
  } catch {
    return false;
  }
}

/** Has the app open its Play Store page on the watch; false when that failed. */
export async function openStoreOnWatch(): Promise<boolean> {
  try {
    return (await host?.call('openStoreOnWatch', [])) === true;
  } catch {
    return false;
  }
}

/** The app remembers this: [watchNeedsApp] is false from now on. */
export function hideWatchOffer(): void {
  host?.call('hideWatchOffer', []).catch(() => undefined);
}

/** Puts `text` on the clipboard: through the app, whose web view may refuse. */
export async function copyText(text: string): Promise<void> {
  if (host) await host.call('copyText', [text]);
  else await navigator.clipboard.writeText(text);
}

/**
 * Per-resource storage of `drive` as this device holds it, measured by the
 * app's own store. Null when there is no app, or it does not know the call
 * (an older app, the desktop mock): then the page asks the drive's server.
 */
export async function driveUsageOnHost(
  drive: string,
): Promise<ResourceUsage[] | null> {
  if (!host) return null;

  try {
    const rows = await host.call('driveUsageBreakdown', [drive]);

    return Array.isArray(rows) ? (rows as ResourceUsage[]) : null;
  } catch {
    return null;
  }
}

/** How long a page has to stay on a resource before the app hears of it. */
export const SHOWN_DELAY_MS = 800;

let shownTimer: ReturnType<typeof setTimeout> | undefined;
let lastShown: string | undefined;

/**
 * Tells the app the page now shows `subject` (reached by a link, a folder's
 * child, a resource just created), so it lands in the app's Recents. Only a
 * resource the page stays on counts: one passed through within
 * `SHOWN_DELAY_MS` is not reported, and the same one twice in a row only once.
 * An empty subject (a page without a resource) cancels the pending report.
 */
export function reportShown(subject: string | undefined): void {
  clearTimeout(shownTimer);
  shownTimer = undefined;

  if (!host || !subject || subject === lastShown) return;

  const channel = host;

  shownTimer = setTimeout(() => {
    shownTimer = undefined;
    lastShown = subject;
    // Not knowing the call (an older app) is fine: nothing else depends on it.
    channel.call('opened', [subject]).catch(() => undefined);
  }, SHOWN_DELAY_MS);
}

/** The theme choice of the settings page, as the app hears it. */
export type HostThemeChoice = 'auto' | 'dark' | 'light';

/**
 * Tells the app the person chose a theme on the settings page, so the app's
 * own screens (top bar, bottom bar, home, chat) follow and the two halves of
 * the screen never disagree. "auto" hands the choice back to the system. An
 * app that does not know the call keeps its own.
 */
export function reportTheme(choice: HostThemeChoice): void {
  host?.call('theme', [choice]).catch(() => undefined);
}

/** localStorage key of the "Show icons in the sidebar" setting. */
export const SHOW_SIDEBAR_ICONS_KEY = 'showSidebarIcons';

/**
 * Tells the app the person switched "Show icons in the sidebar" on the settings
 * page. The app owns the one value (its Home list obeys it too) and pushes it
 * back in with `atomicEmbed.setSidebarIcons` and `?sidebarIcons=` at load. An
 * app that does not know the call keeps its own.
 */
export function reportSidebarIcons(show: boolean): void {
  host?.call('sidebarIcons', [show]).catch(() => undefined);
}

/**
 * Tells the app which drives My tasks looks through, so the list on its Home
 * follows. An app that does not know the call keeps to the open drive.
 */
export function reportTaskScope(scope: 'drive' | 'all'): void {
  host?.call('taskScope', [scope]).catch(() => undefined);
}

/**
 * What the page owns of this session's presence entry. The app owns the rest
 * (`resource`, `following`) and merges these into the entry it announces.
 * `null` clears a field.
 */
export interface HostPresenceFields {
  /** The view's own payload: a cursor inside a document, a table cell. */
  data: unknown;
  /** The thread or chat room being typed in. */
  typing: string | null;
  /** The Meeting this session leads, so joiners open its chat. */
  session: string | null;
}

/**
 * Hands the app the presence fields the page owns (`HostPresenceFields`), to
 * announce with its own. An app that does not know the call keeps announcing
 * without them.
 */
export function reportPresence(fields: HostPresenceFields): void {
  host?.call('presence', [fields]).catch(() => undefined);
}

/** Asks the app to follow `agent`: the app navigates, the page only learns it
 *  through `atomicEmbed.setFollow`. */
export function hostFollow(agent: string): void {
  host?.call('follow', [agent]).catch(() => undefined);
}

/** Asks the app to stop following. */
export function hostUnfollow(): void {
  host?.call('unfollow', []).catch(() => undefined);
}

/**
 * Tells the app this device started leading `meeting` (the page wrote the
 * resources). The app keeps the lead, announces it as the presence `session`,
 * posts the "Viewing" trail and pushes it back in with `atomicEmbed.setMeeting`.
 */
export function hostMeetingStarted(meeting: string): void {
  host?.call('meetingStarted', [meeting]).catch(() => undefined);
}

/** Tells the app the meeting this device led has ended. */
export function hostMeetingEnded(meeting: string): void {
  host?.call('meetingEnded', [meeting]).catch(() => undefined);
}

/** Whether the page runs in an app that can answer its calls (not the
 *  desktop mock, not a plain browser). */
export function hasActionsHost(): boolean {
  return !!host;
}

/**
 * Asks the app to start the audio/video call of `meeting`. The web view of
 * this page is replaced when the app navigates (following the leader), so the
 * call lives in a page of its own that the app keeps (`?call=`, see
 * `CallPage.tsx`). Resolves true when the app took the call, false when it
 * cannot (an older app, the desktop mock, no microphone permission yet
 * decided against): the page then hides its call button.
 */
export async function joinCall(meeting: string): Promise<boolean> {
  if (!host) return false;

  try {
    return (await host.call('joinCall', [meeting])) === true;
  } catch {
    return false;
  }
}

/**
 * The call page asks the app for a LiveKit grant for `room` (the sha256 of
 * the meeting subject): the app holds the account and calls the saas itself,
 * so no session or CORS is needed in the page. Null when the app has none
 * (not signed in, an older app): the call goes peer-to-peer.
 */
export async function livekitToken(
  room: string,
  name: string,
): Promise<{ url: string; token: string } | null> {
  if (!host) return null;

  try {
    const grant = (await host.call('livekitToken', [room, name])) as {
      url?: unknown;
      token?: unknown;
    } | null;

    return typeof grant?.url === 'string' && typeof grant.token === 'string'
      ? { url: grant.url, token: grant.token }
      : null;
  } catch {
    return null;
  }
}

/** The call page tells the app how its call is carried, for the app to show. */
export function reportCallTransport(transport: 'livekit' | 'mesh'): void {
  host?.call('callTransport', [transport]).catch(() => undefined);
}

/** The call page's Leave button: the app ends the call (and its tile). */
export function leaveCall(): void {
  host?.call('leaveCall', []).catch(() => undefined);
}

/**
 * The agents this person blocked. Undefined when there is no app, or it keeps
 * no such list (an older app, the desktop mock).
 */
export async function readBlockedPeople(): Promise<string[] | undefined> {
  try {
    const list = await host?.call('blockedPeople', []);

    return Array.isArray(list) ? (list as string[]) : undefined;
  } catch {
    return undefined;
  }
}

/** Asks the app to block `agent`. It asks the person first; false when they
 *  changed their mind. Throws when it failed. */
export async function askBlockPerson(
  agent: string,
  name: string,
): Promise<boolean> {
  return (await host?.call('blockPerson', [agent, name])) === true;
}

/** Asks the app to unblock `agent`. Throws when it failed. */
export async function askUnblockPerson(agent: string): Promise<void> {
  await host?.call('unblockPerson', [agent]);
}

/** A comment someone reports to the Atomic team. */
export interface ReportedComment {
  id: string;
  text: string;
  author: string;
  authorName: string;
  /** The resource commented on. */
  about: string;
}

/**
 * Opens the app's own report dialog for `comment`. False when there is no app
 * or it has none: then the page shows its own.
 */
export async function reportCommentInApp(
  comment: ReportedComment,
): Promise<boolean> {
  try {
    return (
      (await host?.call('reportComment', [
        comment.author,
        comment.authorName,
        comment.about,
        comment.id,
        comment.text,
      ])) === true
    );
  } catch {
    return false;
  }
}
