// @wc-ignore-file
import {
  CollectionBuilder,
  conversations,
  core,
  dataBrowser,
  isPropertySubject,
  server,
  type Resource,
  type Store,
} from '@tomic/react';
import { moveToTrash } from '@helpers/trash';
import { removeRecentResource } from '@helpers/recentResources';
import {
  askToDelete,
  type DeleteQuestionItem,
} from '@components/DeleteQuestion/deleteQuestionState';
import type { MadeInChat } from './madeInChat';

/** As many names as fit in a dialog on a phone. */
const MOST_NAMES = 5;
/** Looking into this many resources is quick; more would keep the person
 *  waiting for a question that says "more than" just as well. */
const MOST_LOOKED_INTO = 300;

export interface DeleteForAssistant {
  store: Store;
  /** The drive of what names no other. */
  drive: string;
  subjects: string[];
  made: MadeInChat;
  signal?: AbortSignal;
}

const NOTHING = 'Nothing was deleted';

/**
 * Moves what the assistant wants gone to the Trash, after one question to the
 * person that names it and counts it. No question for what this conversation
 * made, with nothing of somebody else in it. What is in the Trash already is
 * destroyed, so that always asks: the person may have written in it since. Only
 * when nothing else is to go: a second try often names what went the first time.
 *
 * Returns what a model reads about it.
 */
export async function deleteForAssistant({
  store,
  drive,
  subjects,
  made,
  signal,
}: DeleteForAssistant): Promise<string> {
  const asked = new Set(subjects);

  if ([...asked].some(each => made.wasRefused(each)))
    return `${NOTHING}: the user already said no to this. Do not ask again.`;

  const { found: all, refusals } = await whatMayGo(store, drive, asked);
  // Together with something that still had to go there, what is in the Trash
  // already is where it was meant to go. Alone, it is meant to go for good.
  const found =
    refusals.length > 0 || all.some(each => !each.inTrash)
      ? all.filter(each => !each.inTrash)
      : all;
  const there = all.length - found.length;
  if (there > 0)
    refusals.push(
      `${count(there)} in the Trash already, and left there: that is enough.`,
    );
  const said = refusals.length > 0 ? ` ${refusals.join(' ')}` : '';

  if (found.length === 0) return `${NOTHING}.${said}`;

  const counted = await countInside(store, found);

  if (
    !counted.every(
      ({ target, inside, more }) =>
        !target.inTrash &&
        [target.resource.subject, ...inside].every(each => made.has(each)) &&
        !more,
    )
  ) {
    const answer = await askToDelete(
      {
        count: found.length,
        items: counted.slice(0, MOST_NAMES).map(toItem),
        forGood: found.filter(each => each.inTrash).length,
      },
      signal,
    );

    if (answer === 'nobody')
      return `${NOTHING}: nobody is here to agree to it, and only the user decides that. Tell them what you would delete, and why.`;

    if (answer === 'stopped') return `${NOTHING}: the user stopped you.`;

    if (answer === 'no') {
      made.refuse([...asked]);

      return `${NOTHING}: the user was asked and said no. ${count(found.length)} still there. Do not try it again or in another way. Go on without it, or ask what they want.`;
    }

    return `The user agreed. ${await removeAll(store, found)}${said}`;
  }

  return `You made this in this conversation, so the user was not asked. ${await removeAll(store, found)}${said}`;
}

/** For a tool that deletes a part of something for good, such as a question of
 *  a form: throws unless the person agrees or this conversation made it. */
export const mayRemoveForGood =
  (made: MadeInChat, signal?: AbortSignal) =>
  async ({ subject }: Resource, title: string): Promise<void> => {
    if (made.has(subject)) return;

    const answer = made.wasRefused(subject)
      ? 'no'
      : await askToDelete(
          {
            count: 1,
            items: [{ subject, title, inside: 0, more: false, rows: false }],
            forGood: 1,
          },
          signal,
        );

    if (answer === 'yes') return;
    if (answer === 'no') made.refuse([subject]);

    throw new Error(
      answer === 'no'
        ? `${NOTHING}: the user said no. Do not try it again.`
        : `${NOTHING}: the user did not agree to it. Tell them what you would delete, and why.`,
    );
  };

interface Target {
  resource: Resource;
  drive: string;
  /** In the Trash already: deleting it is for good. */
  inTrash: boolean;
}

const count = (n: number) => (n === 1 ? '1 resource is' : `${n} resources are`);

/** The outermost of `subjects`: what is in one of the others goes with it. */
async function whatMayGo(
  store: Store,
  openDrive: string,
  subjects: Set<string>,
): Promise<{ found: Target[]; refusals: string[] }> {
  const agent = store.getAgent()?.subject;
  const found: Target[] = [];
  const refusals: string[] = [];

  for (const subject of subjects) {
    const resource = await store.getResource(subject).catch(() => undefined);
    const no = (why: string) => refusals.push(`${subject}: ${why}`);

    if (!resource || resource.error || store.isDestroyed(subject)) {
      no('not found.');
      continue;
    }

    if (resource.hasClasses(server.classes.drive)) {
      no('a drive is deleted by the user, in the menu of the drive.');
      continue;
    }

    if (resource.hasClasses(conversations.classes.conversation)) {
      no('a conversation cannot be deleted; the user can leave it.');
      continue;
    }

    if (isPropertySubject(subject)) {
      no('a property cannot be deleted. Remove it from its class instead.');
      continue;
    }

    if (!agent || !(await resource.canWrite(agent))[0]) {
      no('the user may not change this.');
      continue;
    }

    const drive = store.driveOfSubject(subject) || openDrive;
    // Else its Trash is not known.
    await store.getResource(drive).catch(() => undefined);
    const trash = store.peekTrashFolder(drive);

    if (subject === trash) {
      no('this is the Trash itself.');
      continue;
    }

    const { above, trashed } = await parentsOf(store, resource, trash);
    if (!above.some(each => subjects.has(each)))
      found.push({ resource, drive, inTrash: trashed });
  }

  return { found, refusals };
}

async function parentsOf(
  store: Store,
  resource: Resource,
  trash: string | undefined,
): Promise<{ above: string[]; trashed: boolean }> {
  const above: string[] = [];
  let parent: unknown = resource.get(core.properties.parent);

  while (typeof parent === 'string' && !above.includes(parent)) {
    above.push(parent);
    parent = (await store.getResource(parent).catch(() => undefined))?.get(
      core.properties.parent,
    );
  }

  return { above, trashed: !!trash && above.includes(trash) };
}

interface Counted {
  target: Target;
  /** Everything in it, at any depth. */
  inside: string[];
  /** The rows of a table, without its views and the like. */
  rows?: number;
  more: boolean;
}

/** What goes along. Looks no further than a few hundred resources, together. */
async function countInside(
  store: Store,
  targets: Target[],
): Promise<Counted[]> {
  let budget = MOST_LOOKED_INTO;
  const counted: Counted[] = [];

  for (const target of targets) {
    const { resource, drive } = target;
    const inside: string[] = [];
    const open = [resource.subject];
    const rowClass = resource.hasClasses(dataBrowser.classes.table)
      ? resource.get(core.properties.classtype)
      : undefined;

    while (open.length > 0 && budget > 0) {
      budget -= 1;
      inside.push(
        ...(await childrenOf(store, drive, open.shift()!)).filter(child => {
          if (inside.includes(child)) return false;
          open.push(child);

          return true;
        }),
      );
    }

    counted.push({
      target,
      inside,
      rows:
        typeof rowClass === 'string'
          ? (await childrenOf(store, drive, resource.subject, rowClass)).length
          : undefined,
      more: open.length > 0,
    });
  }

  return counted;
}

async function childrenOf(
  store: Store,
  drive: string,
  parent: string,
  isA?: string,
): Promise<string[]> {
  const collection = new CollectionBuilder(store)
    .setDrive(drive)
    .setPageSize(1000)
    .setProperty(core.properties.parent)
    .setValue(parent);

  if (isA) collection.addFilter({ property: core.properties.isA, value: isA });

  return collection.buildAndFetch().then(built => built.getAllMembers());
}

function toItem({ target, inside, rows, more }: Counted): DeleteQuestionItem {
  const { subject, title } = target.resource;

  return {
    subject,
    title,
    inside: rows ?? inside.length,
    // The rows are all counted, whatever is in them.
    more: more && rows === undefined,
    rows: rows !== undefined,
  };
}

async function removeAll(store: Store, targets: Target[]): Promise<string> {
  const failed: string[] = [];
  const done = { trash: 0, gone: 0 };

  for (const { resource, drive, inTrash } of targets) {
    try {
      if (inTrash) {
        await resource.destroy();
        removeRecentResource(
          store.getAgent()?.subject,
          drive,
          resource.subject,
        );
        done.gone += 1;
      } else {
        await moveToTrash(store, resource.subject, drive);
        done.trash += 1;
      }
    } catch (e) {
      failed.push(`${resource.subject}: ${(e as Error).message}`);
    }
  }

  return [
    done.trash > 0
      ? `${count(done.trash)} now in the Trash, where the user can restore them.`
      : '',
    done.gone > 0 ? `${count(done.gone)} deleted for good.` : '',
    failed.length > 0 ? `Not deleted: ${failed.join('; ')}` : '',
  ]
    .filter(Boolean)
    .join(' ');
}
