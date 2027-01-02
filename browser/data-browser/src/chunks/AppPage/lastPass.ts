// @wc-ignore-file
import { neverSeen, notSeenNote } from './appTrySteps.js';
import type { SeenRows } from './checkAnswers.js';

interface Seen {
  did: Map<string, Set<SeenRows['did'][number]>>;
  told: string;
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
      told: '',
    });
  }

  public saw(app: string, seen: SeenRows[] = []): void {
    const known = this.apps.get(app);

    for (const { table, did } of seen)
      known?.did.set(table, new Set([...(known.did.get(table) ?? []), ...did]));
  }

  /** What was never seen, in words. Undefined when that is nothing, or was
   *  told before. */
  public note(app: string): string | undefined {
    const known = this.apps.get(app);
    if (!known) return undefined;

    const never = neverSeen(
      [...known.did].map(([table, did]) => ({ table, did: [...did] })),
    );
    const isNew = never !== known.told;
    known.told = never;

    return isNew && never
      ? notSeenNote(never, 'in any check or try')
      : undefined;
  }
}
