// @wc-ignore-file
import { createRequire } from 'node:module';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  Agent,
  core,
  dataBrowser,
  JSCryptoProvider,
  LoroLoader,
  Store,
} from '@tomic/react';
import { deleteForAssistant } from './deleteForAssistant';
import { MadeInChat } from './madeInChat';
import {
  currentDeleteQuestion,
  subscribeDeleteQuestion,
  type DeleteAnswer,
  type DeleteQuestion,
} from '@components/DeleteQuestion/deleteQuestionState';

const held = vi.hoisted(() => ({ store: undefined as unknown }));

/** Stands in for the local database, which tests do not have. */
vi.mock('@tomic/react', async importOriginal => {
  const real = await importOriginal<typeof import('@tomic/react')>();

  class CollectionBuilder {
    private parent = '';
    private isA?: string;
    public setDrive = () => this;
    public setPageSize = () => this;
    public setProperty = () => this;

    public setValue(parent: string) {
      this.parent = parent;

      return this;
    }

    public addFilter({ value }: { value: string }) {
      this.isA = value;

      return this;
    }

    public async buildAndFetch() {
      const members = [...(held.store as Store).resources.values()].filter(
        each =>
          each.get(real.core.properties.parent) === this.parent &&
          (!this.isA || each.hasClasses(this.isA)),
      );

      return { getAllMembers: async () => members.map(each => each.subject) };
    }
  }

  return { ...real, CollectionBuilder };
});

const ROW = 'https://example.com/training';
let store: Store;
let drive: string;
let made: MadeInChat;
let stop: (() => void) | undefined;
let questions: DeleteQuestion[];

/** The person, who gives this answer to every question. */
function answers(given: DeleteAnswer) {
  stop = subscribeDeleteQuestion(() => {
    const asked = currentDeleteQuestion();
    if (!asked) return;
    questions.push(asked.question);
    queueMicrotask(() => asked.answer(given));
  });
}

async function add(name: string, parent = drive, isA: string = ROW) {
  const resource = await store.newResource({
    parent,
    isA,
    propVals: { [core.properties.name]: name },
  });
  await resource.save();

  return resource.subject;
}

async function table(name: string, rows: number) {
  const resource = await store.newResource({
    parent: drive,
    isA: dataBrowser.classes.table,
    propVals: {
      [core.properties.name]: name,
      [core.properties.classtype]: ROW,
    },
  });
  await resource.save();
  await add('Alle', resource.subject, 'https://example.com/view');
  for (let i = 1; i <= rows; i++) await add(`Rit ${i}`, resource.subject);

  return resource.subject;
}

const run = (subjects: string[], signal?: AbortSignal) =>
  deleteForAssistant({ store, drive, subjects, made, signal });

const parentOf = (subject: string) =>
  store.resources.get(subject)?.get(core.properties.parent);

beforeEach(async () => {
  (LoroLoader as unknown as { _Loro: unknown })._Loro = createRequire(
    import.meta.url,
  )('loro-crdt');
  const keys = await Agent.generateKeyPair();
  store = new Store({ inMemory: true });
  held.store = store;
  store.setAgent(
    new Agent(
      new JSCryptoProvider(keys.privateKey),
      `did:ad:agent:${keys.publicKey}`,
    ),
  );
  drive = (await store.createDrive('Thuis', { unhosted: true })).subject;
  made = new MadeInChat();
  questions = [];
});

afterEach(() => stop?.());

describe('what the assistant deletes', () => {
  it('asks one question about all rows, and keeps them all after a no', async () => {
    answers('no');
    const rows = await Promise.all(
      ['Ma', 'Di', 'Wo', 'Do', 'Vr', 'Za'].map(name => add(name)),
    );

    const said = await run(rows);
    expect(questions).toEqual([
      {
        count: 6,
        items: ['Ma', 'Di', 'Wo', 'Do', 'Vr'].map((title, i) => ({
          subject: rows[i],
          title,
          inside: 0,
          more: false,
          rows: false,
        })),
        forGood: 0,
      },
    ]);
    expect(said).toBe(
      'Nothing was deleted: the user was asked and said no. 6 resources are still there. Do not try it again or in another way. Go on without it, or ask what they want.',
    );
    expect(rows.map(parentOf)).toEqual(rows.map(() => drive));

    // Trying again does not nag, until the person says something new.
    expect(await run([rows[2]])).toContain('already said no');
    expect(questions).toHaveLength(1);
    made.newMessage();
    await run([rows[2]]);
    expect(questions).toHaveLength(2);
  });

  it('moves them to the Trash after a yes, and for good from there', async () => {
    answers('yes');
    const row = await add('Ma');

    expect(await run([row, row])).toBe(
      'The user agreed. 1 resource is now in the Trash, where the user can restore them.',
    );
    expect(parentOf(row)).toBe(store.peekTrashFolder(drive));

    const destroy = vi
      .spyOn(store.resources.get(row)!, 'destroy')
      .mockResolvedValue(undefined);
    expect(await run([row])).toBe(
      'The user agreed. 1 resource is deleted for good.',
    );
    expect(questions.map(each => each.forGood)).toEqual([0, 1]);
    expect(destroy).toHaveBeenCalledOnce();
  });

  it('counts what is in a page or table, and asks once for both', async () => {
    answers('yes');
    const trainings = await table('Trainingen', 3);
    const page = await add('Plan');
    await add('Bijlage', await add('Hoofdstuk', page));
    const [row] = [...store.resources.values()].filter(
      each => each.title === 'Rit 1',
    );

    await run([row.subject, trainings, page]);
    expect(questions).toHaveLength(1);
    expect(questions[0]).toMatchObject({
      count: 2,
      items: [
        { title: 'Trainingen', inside: 3, rows: true },
        { title: 'Plan', inside: 2, rows: false },
      ],
    });
    // The row went along with its table.
    expect(parentOf(row.subject)).toBe(trainings);
  });

  it('does not ask about what it made, unless the person put something in it', async () => {
    answers('no');
    const page = await add('Kladje');
    made.add(page);
    await add('Van mij', page);

    expect(await run([page])).toContain('said no');
    made.newMessage();
    for (const each of store.resources.values())
      if (each.title === 'Van mij') made.add(each.subject);
    expect(await run([page])).toMatch(/^You made this in this conversation/);
    expect(questions).toHaveLength(1);
  });

  it('asks before it deletes for good what it made', async () => {
    answers('no');
    const page = await add('Kladje');
    made.add(page);

    expect(await run([page])).toContain('now in the Trash');
    expect(questions).toEqual([]);
    // The person may have written in it since.
    expect(await run([page])).toContain('said no');
    expect(questions).toMatchObject([{ count: 1, forGood: 1 }]);
    expect(store.isDestroyed(page)).toBe(false);
  });

  it('leaves in the Trash what is there when it names more', async () => {
    const gone = await add('Weg');
    const row = await add('Ma');
    made.add(gone);
    made.add(row);
    await run([gone]);

    expect(await run([gone, row])).toBe(
      'You made this in this conversation, so the user was not asked. 1 resource is now in the Trash, where the user can restore them. 1 resource is in the Trash already, and left there: that is enough.',
    );
    // Nor for good when the other one turns out not to go.
    expect(await run([gone, drive])).toMatch(/^Nothing was deleted\./);
    expect(questions).toEqual([]);
    expect(store.isDestroyed(gone)).toBe(false);
  });

  it('deletes nothing where nobody can answer, or once it was stopped', async () => {
    const row = await add('Ma');
    expect(await run([row])).toMatch(/^Nothing was deleted: nobody is here/);

    stop = subscribeDeleteQuestion(() => undefined);
    const controller = new AbortController();
    const said = run([row], controller.signal);
    await vi.waitFor(() => expect(currentDeleteQuestion()).toBeDefined());
    controller.abort();
    expect(await said).toBe('Nothing was deleted: the user stopped you.');
    expect(currentDeleteQuestion()).toBeUndefined();
    expect(parentOf(row)).toBe(drive);
  });

  it('leaves a drive to the person', async () => {
    answers('yes');
    expect(await run([drive])).toContain('a drive is deleted by the user');
    expect(questions).toHaveLength(0);
  });
});
