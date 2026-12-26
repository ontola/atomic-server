// @wc-ignore-file
import { neverSeen, notSeenNote, oneRowIn } from './appTrySteps.js';
import type { SeenRows } from './checkAnswers.js';

interface Seen {
  did: Map<string, Set<SeenRows['did'][number]>>;
  /** The most rows at once in a try, of each table that the app lists. */
  listed: Map<string, number>;
  told: string;
  toldOneRow: Set<string>;
}

/**
 * What the apps that were made in this chat were seen doing with their rows,
 * over all checks and tries (`notSeenNote`).
 */
export class LastPass {
  private apps = new Map<string, Seen>();

  /** From its making on: an app from before is not half done. */
  public starts(app: string): void {
    this.apps.set(app, {
      did: new Map(),
      listed: new Map(),
      told: '',
      toldOneRow: new Set(),
    });
  }

  /** `tried`: in a try. A check presses buttons, and nobody looks whether each
   *  row shows its own data. */
  public saw(
    app: string,
    seen: SeenRows[] = [],
    { tried = false }: { tried?: boolean } = {},
  ): void {
    const known = this.apps.get(app);
    if (!known) return;

    for (const { table, did, listed } of seen) {
      known.did.set(table, new Set([...(known.did.get(table) ?? []), ...did]));
      if (tried && listed !== undefined)
        known.listed.set(table, Math.max(known.listed.get(table) ?? 0, listed));
    }
  }

  /** What was never seen, in words. Undefined when that is nothing, or was
   *  told before. */
  public note(app: string): string | undefined {
    const known = this.apps.get(app);
    if (!known) return undefined;

    const never = neverSeen(
      [...known.did].map(([table, did]) => ({ table, did: [...did] })),
    );
    const single = oneRowIn(
      [...known.listed].map(([table, listed]) => ({ table, did: [], listed })),
    ).filter(table => !known.toldOneRow.has(table));
    const isNew = never !== known.told;
    known.told = never;
    for (const table of single) known.toldOneRow.add(table);

    return (
      notSeenNote(isNew ? never : '', 'in any check or try', single) ||
      undefined
    );
  }
}
