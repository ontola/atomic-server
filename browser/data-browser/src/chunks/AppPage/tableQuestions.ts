// @wc-ignore-file
import {
  core,
  dataBrowser,
  server,
  type NativeAppWrite,
  type Store,
} from '@tomic/react';
import { canonicalIdentifier, readSchema, schemaValue } from '@tomic/lib';
import { HostError } from '@tomic/plugin';
import { findOwningDrive } from '@tomic/resource-ui/helpers/owningDrive';
import { MAX_REFUSALS } from './appReads';
import { grantAppTable, isOnDevice, tableAgentOf } from './appTableAccess';
import { changesSeen } from './changesSeen';
import { birthCertificate, isBy, readChain } from './ownApp';

/** What the host asks the person, or tells them, for an app. */
export interface TableQuestion {
  table: string;
  title: string;
  /** Where the table is: its drive and the folders in between. */
  place: string;
  /**
   * `ask`: they can say yes. `no-rights`: they cannot change this table
   * themselves. `not-maker`: someone else made the app, so only that person can.
   */
  kind: 'ask' | 'no-rights' | 'not-maker';
  /** The app may not read the table yet, so a yes gives it that as well. */
  reads: boolean;
  /** Gives the app the right. Rejects with what to tell the person. */
  allow: () => Promise<void>;
  /** Told once, when the window has closed. */
  answer: (allowed: boolean) => void;
}

/** Whether two values name one resource, however each is written. */
export const sameSubject = (a: unknown, b: unknown): boolean =>
  typeof a === 'string' &&
  typeof b === 'string' &&
  canonicalIdentifier(a) === canonicalIdentifier(b);

/** Where a write lands: the parent of a new resource, or the resource. */
export const placeOf = (request: NativeAppWrite): string | undefined =>
  request.op === 'create' ? request.parent : request.subject;

/**
 * The table of which `request` adds, changes or deletes a row, or undefined
 * when it is about anything else: another resource, or the table itself.
 */
export async function tableOfRow(
  store: Store,
  request: NativeAppWrite,
): Promise<string | undefined> {
  const place = await store.getResource(placeOf(request) ?? '');
  if (place.error) return undefined;

  const parent = place.get(core.properties.parent);
  const isNew = request.op === 'create';
  if (!isNew && typeof parent !== 'string') return undefined;

  const table = isNew ? place : await store.getResource(parent as string);
  const isA = isNew ? request.isA : place.get(core.properties.isA);
  const rowClass = table.get(core.properties.classtype);

  return !table.error &&
    table.hasClasses(dataBrowser.classes.table) &&
    [isA].flat().some(each => sameSubject(each, rowClass))
    ? table.subject
    : undefined;
}

/** The property that says from which entry of a catalog `app` was installed,
 *  if it was. */
export async function catalogProperty(
  store: Store,
  drive: string,
  app: string,
): Promise<string | undefined> {
  const resource = await store.getResource(app);
  const id = await schemaValue(
    store,
    await readSchema(store, drive),
    resource,
    'app-catalog-id',
  );
  if (id === undefined) return undefined;

  for (const [property, value] of resource.getEntries())
    if (
      value === id &&
      (await store.getResource(property)).get(core.properties.shortname) ===
        'app-catalog-id'
    )
      return property;

  return undefined;
}

/**
 * Who made the app: the signed-in person (or the assistant, which signs as
 * them), someone else, or neither: it came from a catalog, or it was made by
 * another app. In a drive no server hosts a person's app also has an identity.
 */
async function makerOf(
  store: Store,
  { drive, app }: { drive: string; app: string },
): Promise<'person' | 'someone else' | 'not a person'> {
  const chain = await readChain(store, app);
  const [resource, ...above] = chain ?? [];
  const appClass = (await readSchema(store, drive)).classes?.app;

  if (
    !resource ||
    resource.hasClasses(server.classes.installation) ||
    above.some(
      each =>
        each.hasClasses(server.classes.installation) ||
        (appClass && each.hasClasses(appClass)),
    ) ||
    (await catalogProperty(store, drive, app)) ||
    (isOnDevice(store, drive) && !(await tableAgentOf(store, { drive, app })))
  )
    return 'not a person';

  return isBy(await birthCertificate(resource), store.getAgent()?.subject)
    ? 'person'
    : 'someone else';
}

/**
 * What to do when an app writes a row of `table`, where it has no right yet:
 * ask the person, tell them why it cannot be done, or (undefined) neither.
 * Only within one drive: a table of another drive is never asked for.
 */
export async function questionAbout(
  store: Store,
  { drive, app }: { drive: string; app: string },
  table: string,
): Promise<TableQuestion['kind'] | undefined> {
  const person = store.getAgent()?.subject;
  if (!person || !sameSubject(await findOwningDrive(store, table), drive))
    return undefined;
  if (!sameSubject(await findOwningDrive(store, app), drive)) return undefined;

  const maker = await makerOf(store, { drive, app });
  if (maker === 'not a person') return undefined;

  // Who may write a resource may also change its rights.
  const [mayWrite] = await (await store.getResource(table)).canWrite(person);
  if (!mayWrite) return 'no-rights';

  return maker === 'person' ? 'ask' : 'not-maker';
}

/**
 * The questions of one opening of an app: may it change this table?
 *
 * A yes becomes a right on the table (`grantAppTable`), and that right is what
 * every write is checked against, here and by the server, and every read
 * (`AppReads`). Nothing in here lets a write through. What is kept is only that
 * a table was asked about, so that an app that hears no does not ask at every
 * press.
 */
export class TableQuestions {
  /** What was answered, by table: nothing for a yes, or the refusal. */
  private answers = new Map<string, HostError | undefined>();
  private refusals = 0;
  private last: Promise<unknown> = Promise.resolve();

  public constructor(
    private readonly store: Store,
    private readonly ref: { drive: string; app: string },
    private readonly show: (question: TableQuestion | undefined) => void,
    /** Whether the app may read this already. */
    private readonly mayRead: (subject: string) => Promise<boolean>,
  ) {}

  /**
   * Asks about the table these writes are to rows of, once. Rejects with what
   * to tell the app when they are not, when it may not ask, and after a no.
   * After a yes the caller looks at the rights again.
   */
  public async ask(requests: NativeAppWrite[]): Promise<boolean> {
    const tables = await Promise.all(
      requests.map(request => tableOfRow(this.store, request)),
    );
    const [table] = tables;
    if (!table || tables.some(each => each !== table)) return false;

    await this.inTurn(() => this.askAbout(table));

    return true;
  }

  /**
   * Whether the app may read `root`. Asks for reading and changing in one when
   * it is a table that this app was seen changing (`changesSeen`) and the
   * person can allow that. Otherwise only `askToRead`.
   */
  public read(
    root: string,
    askToRead: () => Promise<boolean>,
  ): Promise<boolean> {
    return this.inTurn(async () => {
      // The question before this one can have been about the same table.
      if (await this.mayRead(root)) return true;
      const { subject } = await this.store.getResource(root);
      // A no to changing it was a no to reading it as well.
      if (this.answers.get(subject)) return false;
      const isChanged = changesSeen(this.ref.app).some(
        each => sameSubject(each, subject) || sameSubject(each, root),
      );

      if (
        !isChanged ||
        // They said yes and took it back since.
        this.answers.has(subject) ||
        (await questionAbout(this.store, this.ref, subject)) !== 'ask'
      )
        return askToRead();

      try {
        await this.askAbout(subject);

        return await this.mayRead(root);
      } catch (e) {
        if (e instanceof HostError) return false;
        throw e;
      }
    });
  }

  /** One window at a time, whatever it asks: also about a server. */
  public inTurn<T>(ask: () => Promise<T>): Promise<T> {
    const answer = this.last.then(ask);
    this.last = answer.catch(() => undefined);

    return answer;
  }

  /** The reasons name no table: the app may not be allowed to read it. */
  private async askAbout(table: string): Promise<void> {
    if (!this.answers.has(table)) {
      const kind = await questionAbout(this.store, this.ref, table);
      if (!kind || this.refusals >= MAX_REFUSALS)
        throw new HostError('forbidden', NOT_ASKED);
      const allowed = await this.answerTo(table, kind);
      if (!allowed) this.refusals++;
      this.answers.set(
        table,
        allowed ? undefined : new HostError('forbidden', REFUSED[kind]),
      );
    }

    const refusal = this.answers.get(table);
    if (refusal) throw refusal;
  }

  private async answerTo(
    table: string,
    kind: TableQuestion['kind'],
  ): Promise<boolean> {
    const { title } = await this.store.getResource(table);
    const parents = (await readChain(this.store, table))?.slice(1) ?? [];
    const reads = !(await this.mayRead(table));
    const allowed = await new Promise<boolean>(resolve =>
      this.show({
        table,
        title,
        kind,
        reads,
        place: parents
          .map(each => each.title)
          .reverse()
          .join(' / '),
        allow: () => grantAppTable(this.store, { ...this.ref, table }),
        answer: resolve,
      }),
    );
    this.show(undefined);

    return allowed;
  }
}

const REFUSED: Record<TableQuestion['kind'], string> = {
  ask: 'The user does not let this app change this table. They are asked again when they open the app again.',
  'no-rights': 'The user cannot change this table either, so this app may not.',
  'not-maker':
    'Only the person who made this app can let it change this table.',
};

/** For an app that is not the person's own, or a table of another drive. */
const NOT_ASKED =
  'This app may only write its own data. It may change a table of the user once they add it as a tab on that table.';
