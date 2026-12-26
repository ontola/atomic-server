// @wc-ignore-file
import {
  core,
  dataBrowser,
  destinationTablesFor,
  server,
  type Resource,
  type Store,
} from '@tomic/react';
import { canonicalizeScheme } from '@tomic/lib';
import { HostError } from '@tomic/plugin';
import { canViewAccess } from '@helpers/extensions/viewPolicy';

/** What the person lets an app read outside its own data. */
export interface ReadConsent {
  /** What they allowed: each of these, with everything below it. */
  granted(): string[];
  /** Asks them about `root`. False when they refuse, or refused it before. */
  ask(root: string): Promise<boolean>;
  /** Tells the app's author, once, that a list was cut short. */
  leftOut(): void;
}

/** The app, and what the host opened it on. None of it comes from the frame. */
export interface AppPlace {
  app: string;
  drive: string;
  table?: string;
  pageOf?: string;
}

/**
 * Readable for whoever knows the id, but never listed. Agents are so on the
 * server too (`is_readable_by_id`). The rest is schema: an app needs the names
 * of columns and options to show a row.
 */
const READABLE_BY_ID: string[] = [
  core.classes.agent,
  core.classes.class,
  core.classes.property,
  core.classes.datatype,
  core.classes.ontology,
  dataBrowser.classes.tag,
];

const REFUSED =
  'This app may only read its own data, unless the person allows more. Let them choose with store.ui.pickResource().';

export function isReadableById(resource: Resource): boolean {
  const classes = resource.get(core.properties.isA) as unknown;

  // Some, not all: a select column is a Property and a SelectProperty.
  return (
    Array.isArray(classes) && classes.some(c => READABLE_BY_ID.includes(c))
  );
}

/**
 * What an app may read, for one request.
 *
 * Its own subtree, the table or page the host opened it on, what names its
 * agent, what is public, and what the person allowed. The page's store reads
 * with the person's rights, so nothing after this would refuse the app.
 */
export class AppReads {
  private agent?: Promise<string | undefined>;
  private siblings?: Promise<string[]>;

  constructor(
    private store: Store,
    private place: AppPlace,
    /** The app's own agent, as whoever holds its key says. */
    private findAgent: () => Promise<string | undefined>,
    private consent?: ReadConsent,
  ) {}

  /** Whether the app may read `subject` without a question. */
  async allows(subject: string): Promise<boolean> {
    const { table, pageOf } = this.place;
    const readRoots = [
      ...(table ? [table] : []),
      ...(pageOf ? [pageOf] : []),
      ...(this.consent?.granted() ?? []),
    ];

    if (await this.within(subject, { readRoots })) return true;

    const siblings = await (this.siblings ??= this.siblingTables());
    if (
      siblings.length &&
      (await this.within(subject, { readRoots: siblings }))
    )
      return true;

    const agent = await (this.agent ??= this.findAgent());

    return !!agent && (await this.within(subject, { agent }));
  }

  /** The subject's resource. Asks the person if it is not the app's to read. */
  async read(subject: string): Promise<Resource> {
    const resource = await this.store.getResource(subject);
    if (resource.error) throw resource.error;
    if (!isReadableById(resource)) await this.require(resource.subject);

    return resource;
  }

  /** Asks the person about `root`, by default what `subject` is part of. */
  async require(subject: string, root?: string): Promise<void> {
    if (await this.allows(subject)) return;
    if (await this.consent?.ask(root ?? (await this.rootOf(subject)))) return;

    throw new HostError('forbidden', REFUSED);
  }

  /** The `subjects` the app may read. Which others there are is data too. */
  async only(subjects: string[]): Promise<string[]> {
    const allowed = await Promise.all(subjects.map(s => this.allows(s)));
    if (allowed.includes(false)) this.consent?.leftOut();

    return subjects.filter((_, i) => allowed[i]);
  }

  /** An ancestor that cannot be read says nothing in the app's favour. */
  private within(
    subject: string,
    scope: { readRoots?: string[]; agent?: string },
  ): Promise<boolean> {
    return canViewAccess(
      this.store,
      subject,
      { kind: 'app', root: this.place.app, ...scope },
      'read',
    ).catch(() => false);
  }

  /**
   * The tables made together with the one the app is on. The list is a setting
   * of what they are in, which can be an app, so only its own tables count.
   */
  private async siblingTables(): Promise<string[]> {
    const { drive, table } = this.place;
    if (!table) return [];
    const parentOf = async (subject: string) =>
      (await this.store.getResource(subject)).get(core.properties.parent);

    try {
      const tables = await destinationTablesFor(this.store, drive, table);
      const parent = await parentOf(table);
      const own = await Promise.all(
        Object.values(tables ?? {}).map(async sibling =>
          (await parentOf(sibling.table)) === parent ? [sibling.table] : [],
        ),
      );

      return own.flat();
    } catch {
      return [];
    }
  }

  /** The table `subject` is in, or `subject` itself: what a question is about. */
  private async rootOf(subject: string): Promise<string> {
    const seen = new Set<string>();
    let current: unknown = subject;

    while (typeof current === 'string' && !seen.has(current)) {
      seen.add(current);
      const resource: Resource | undefined = await this.store
        .getResource(current)
        .catch(() => undefined);
      if (!resource || resource.error) break;
      if (resource.hasClasses(dataBrowser.classes.table)) return current;
      if (resource.hasClasses(server.classes.drive)) break;
      current = resource.get(core.properties.parent);
    }

    return subject;
  }
}

/** A person who refused this often is not asked again until the app reopens. */
export const MAX_REFUSALS = 3;

/**
 * The answers of a person in one open app. Each question is asked once, also
 * when a hundred rows need it at the same time, so that an app can't nag.
 */
export function readConsent(
  granted: () => string[],
  ask: (root: string) => Promise<boolean>,
): ReadConsent {
  const asking = new Map<string, Promise<boolean>>();
  const refused = new Set<string>();
  let last: Promise<unknown> = Promise.resolve();
  let told = false;

  return {
    granted,
    ask: subject => {
      const root = canonicalizeScheme(subject);
      if (refused.has(root)) return Promise.resolve(false);

      let answer = asking.get(root);

      if (!answer) {
        // One after the other, so that a refusal counts for those that wait.
        answer = last
          .then(() => refused.size < MAX_REFUSALS && ask(subject))
          .then(allowed => {
            if (!allowed) refused.add(root);

            return allowed;
          })
          .finally(() => asking.delete(root));
        asking.set(root, answer);
        last = answer.catch(() => undefined);
      }

      return answer;
    },
    leftOut: () => {
      if (told) return;
      told = true;
      console.warn(
        'An app searched for more than it may read, so results were left out. It can ask for them with store.ui.pickResource().',
      );
    },
  };
}
