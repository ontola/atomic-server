// @wc-ignore-file
import {
  blobSubjectFromDownloadUrl,
  core,
  dataBrowser,
  Datatype,
  destinationTablesFor,
  server,
  type Resource,
  type Store,
} from '@tomic/react';
import { canonicalizeScheme } from '@tomic/lib';
import { HostError } from '@tomic/plugin';
import { canViewAccess } from '@helpers/extensions/viewPolicy';
import type { HostRequest } from './hostStore';
import {
  addressesSaved,
  idsLookedUp,
  otherServersFor,
  otherServersToLoad,
  readerWithin,
  valuesSaved,
} from './otherServers';

/** Its address, and its `blob` and `chunks` when it is an uploaded one. */
type FileToLoad = [address: string, blob?: unknown, chunks?: unknown];

/** What the person lets an app read outside its own data, and contact. */
export interface ReadConsent {
  /** What they allowed: each of these, with everything below it. */
  granted(): string[];
  /** Asks them about `root`. False when they refuse, or refused it before. */
  ask(root: string): Promise<boolean>;
  /** The servers they let it contact, as origins. */
  contacts(): string[];
  /** Asks them about the server at `origin`, as `ask` does about a place. */
  askContact(origin: string): Promise<boolean>;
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

/** A page shows the title of what these name, so it looks that up. */
const RELATIONS = [Datatype.ATOMIC_URL, Datatype.RESOURCEARRAY];

/** Every way to write a picture or a mention has one of these, or an escape. */
const MAY_LOAD = /!\[|<|\[[@/]|[&\\]/;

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
  /** Reads without a question, so from no server that would need one. */
  private quiet: Pick<Store, 'getResource'>;

  constructor(
    private store: Store,
    private place: AppPlace,
    /** The app's own agent, as whoever holds its key says. */
    private findAgent: () => Promise<string | undefined>,
    private consent?: ReadConsent,
  ) {
    this.quiet = readerWithin(
      store,
      place.drive,
      () => consent?.contacts() ?? [],
    );
  }

  /** Asks the person about each other server that looking up `ids` contacts. */
  async reach(ids: string[]): Promise<void> {
    for (const id of ids)
      for (const origin of await this.serversFor(id))
        await this.contact(origin);
  }

  private serversFor(id: string): Promise<string[]> {
    return otherServersFor(this.store, this.place.drive, id);
  }

  /** Asks for all that serving `request` contacts, or what it saves later. */
  async reachFor(request: HostRequest): Promise<void> {
    await this.reach(idsLookedUp(request));
    for (const address of addressesSaved(request))
      await this.reachLoad(address);
    for (const [property, texts] of valuesSaved(request))
      await this.reachValue(property, texts);
    if (typeof request.markdown === 'string')
      await this.reachMarkdown(request.markdown);
  }

  /** Asks for what the page looks up or loads where it shows a value. */
  private async reachValue(property: string, texts: string[]): Promise<void> {
    const others = await Promise.all(texts.map(text => this.serversFor(text)));
    if (!others.flat().length && !texts.some(text => MAY_LOAD.test(text)))
      return;

    // `reachFor` asked for the property itself already.
    const datatype = await this.store.getProperty(property).then(
      found => found.datatype,
      () => undefined,
    );
    // One that is not known now can turn out to be either later.
    if (!datatype || RELATIONS.includes(datatype)) await this.reach(texts);
    if (!datatype || datatype === Datatype.MARKDOWN)
      for (const text of texts) await this.reachMarkdown(text);
  }

  private async reachMarkdown(markdown: string): Promise<void> {
    if (!MAY_LOAD.test(markdown)) return;
    const { markdownContents } =
      await import('@tomic/resource-ui/chunks/RTE/markdownContents');
    const { images, mentions } = markdownContents(markdown);
    await this.reach(mentions);
    for (const image of images)
      await this.reachLoad(image, blobSubjectFromDownloadUrl(image));
  }

  /** Asks as `reach` does, for a picture or file the page itself loads. */
  async reachLoad(...file: FileToLoad): Promise<void> {
    for (const origin of await this.serversOf(file)) await this.contact(origin);
  }

  /** Whether that needs no question. Asks nothing. */
  async mayLoad(...file: FileToLoad): Promise<boolean> {
    const allowed = this.consent?.contacts() ?? [];

    return (await this.serversOf(file)).every(each => allowed.includes(each));
  }

  private serversOf(file: FileToLoad): Promise<string[]> {
    return otherServersToLoad(this.store, this.place.drive, ...file);
  }

  /** Before an app makes Atomic contact another server, the person allows it. */
  async contact(origin: string): Promise<void> {
    if (this.consent?.contacts().includes(origin)) return;
    if (await this.consent?.askContact(origin)) return;

    throw new HostError(
      'forbidden',
      `The person has not allowed this app to contact ${new URL(origin).host}.`,
    );
  }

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

  /** The subject's resource. Asks the person if it is not the app's to read,
   *  or refuses it when `mayAsk` is false. */
  async read(subject: string, mayAsk = true): Promise<Resource> {
    if (mayAsk) await this.reach([subject]);
    const from = mayAsk ? this.store : this.quiet;
    const resource = await from.getResource(subject);
    if (resource.error) throw resource.error;
    if (isReadableById(resource)) return resource;
    if (mayAsk) await this.require(resource.subject);
    else if (!(await this.allows(resource.subject)))
      throw new HostError('forbidden', REFUSED);

    return resource;
  }

  /** Asks the person about `root`, by default what `subject` is part of. */
  async require(subject: string, root?: string): Promise<void> {
    await this.reach([subject]);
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
      this.quiet,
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
      (await this.quiet.getResource(subject)).get(core.properties.parent);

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
      const resource: Resource | undefined = await this.quiet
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

interface Answers {
  granted: () => string[];
  ask: (what: string) => Promise<boolean>;
}

/**
 * The answers of a person in one open app. Each question is asked once, also
 * when a hundred rows need it at the same time, so that an app can't nag.
 */
export function readConsent(
  granted: Answers['granted'],
  ask: Answers['ask'],
  contact: Answers = { granted: () => [], ask: async () => false },
): ReadConsent {
  const asking = new Map<string, Promise<boolean>>();
  const refused = new Set<string>();
  let last: Promise<unknown> = Promise.resolve();
  let told = false;

  const once = (key: string, question: () => Promise<boolean>) => {
    if (refused.has(key)) return Promise.resolve(false);

    let answer = asking.get(key);

    if (!answer) {
      // One after the other, so that a refusal counts for those that wait.
      answer = last
        .then(() => refused.size < MAX_REFUSALS && question())
        .then(allowed => {
          if (!allowed) refused.add(key);

          return allowed;
        })
        .finally(() => asking.delete(key));
      asking.set(key, answer);
      last = answer.catch(() => undefined);
    }

    return answer;
  };

  return {
    granted,
    ask: root => once(canonicalizeScheme(root), () => ask(root)),
    contacts: contact.granted,
    askContact: origin => once(`contact ${origin}`, () => contact.ask(origin)),
    leftOut: () => {
      if (told) return;
      told = true;
      console.warn(
        'An app searched for more than it may read, so results were left out. It can ask for them with store.ui.pickResource().',
      );
    },
  };
}
