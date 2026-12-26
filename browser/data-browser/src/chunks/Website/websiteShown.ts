// @wc-ignore-file
import {
  commits,
  commitSignature,
  type Resource,
  type Store,
} from '@tomic/react';
import { sameDrive } from '@helpers/driveSubjects';
import { sameAgentKey } from '@helpers/verifyAgentSecret';
import { shownKey } from './buildWebsite';
import { driveAbove, type ShownItem } from './websiteContent';

/** As a version on the server has it: without titles, which change. */
export type PublishedItem = Omit<ShownItem, 'title'>;

/** What a version shows. Undefined for one that did not record it. */
export function publishedItems(shown: unknown): PublishedItem[] | undefined {
  return Array.isArray(shown)
    ? shown.filter(
        item =>
          typeof item?.subject === 'string' && typeof item.kind === 'string',
      )
    : undefined;
}

export interface ItemToConfirm extends ShownItem {
  /** It is not in the drive of the website, or that cannot be told. */
  elsewhere: boolean;
}

/**
 * What the person has to see before `shown` goes online: what is new since
 * `online` and comes from another drive, and all that is new when someone
 * else, such as an agent, made or changed the website. What cannot be
 * found out counts as from elsewhere, or by someone else.
 */
export async function itemsToConfirm(
  store: Store,
  website: Resource,
  shown: ShownItem[],
  online: PublishedItem[] = [],
): Promise<ItemToConfirm[]> {
  const known = new Set(online.map(shownKey));
  const added = shown.filter(item => !known.has(shownKey(item)));
  if (!added.length) return [];

  const driveOf = (subject: string) =>
    driveAbove(store, subject).catch(() => undefined);
  const [home, isOwn] = await Promise.all([
    driveOf(website.subject),
    isOwnWork(store, website).catch(() => false),
  ]);
  const items = await Promise.all(
    added.map(async item => ({
      ...item,
      elsewhere:
        !home || !sameDrive(home, await driveOf(item.document ?? item.subject)),
    })),
  );

  return items
    .filter(({ elsewhere }) => elsewhere || !isOwn)
    .sort((a, b) => Number(b.elsewhere) - Number(a.elsewhere));
}

/** Whether every change to the website is by the signed-in person. */
async function isOwnWork(store: Store, website: Resource): Promise<boolean> {
  const me = store.getAgent()?.subject;
  const maker = website.getCreatedBy();
  const last = website.get(commits.properties.lastCommit);
  const signature =
    typeof last === 'string' ? commitSignature(last) : undefined;
  if (!me || !maker || !signature || !sameAgentKey(maker, me)) return false;

  const history = await store.getHistoryAttribution(website.subject);
  // A server that did not keep every change cannot tell.
  if (!history?.complete) return false;
  const changes = history.attributions;

  return (
    changes.some(change => change.signature === signature) &&
    changes.every(change => change.verified && sameAgentKey(change.signer, me))
  );
}
