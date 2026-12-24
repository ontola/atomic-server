/** The bridge as Dart calls it: two people on one real server. */
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { Agent } from '@tomic/lib';
import {
  startServer,
  type ServerHandle,
} from '../../lib/tests/server-fixture.js';
import { openAtomicWeb } from '../src/index.js';
import type { TypedProps } from '../src/values.js';

const P = 'https://atomicdata.dev/properties/';
const FOLDER = 'https://atomicdata.dev/classes/Folder';

type Answer = { ok?: any; error?: { kind: string; message: string } };

class Person {
  public readonly events: string[] = [];
  private readonly web = openAtomicWeb((kind, subject) =>
    this.events.push(`${kind} ${subject}`),
  );

  public async ask(method: string, ...args: unknown[]): Promise<Answer> {
    return JSON.parse(await this.web.call(method, JSON.stringify(args)));
  }

  /** The answer of a call that has to work. */
  public async do(method: string, ...args: unknown[]): Promise<any> {
    const { ok, error } = await this.ask(method, ...args);
    if (error) throw new Error(`${method}: ${error.kind} ${error.message}`);

    return ok;
  }

  public async upload(parent: string, name: string, text: string) {
    const bytes = new TextEncoder().encode(text);

    return JSON.parse(
      await this.web.uploadFile(parent, name, 'text/plain', bytes),
    ) as Answer;
  }

  public async read(file: string) {
    const bytes = await this.web.readFile(file);

    return typeof bytes === 'string' ? bytes : new TextDecoder().decode(bytes);
  }
}

async function secret(): Promise<string> {
  const { publicKey, privateKey } = await Agent.generateKeyPair();

  return Agent.buildSecret(privateKey, `did:ad:agent:${publicKey}`);
}

describe('the bridge on a server', () => {
  let node: ServerHandle;
  const owner = new Person();
  const guest = new Person();
  let drive: string;

  const folder = (parent: string, name: string): Promise<string> =>
    owner.do('createResource', {
      [`${P}isA`]: ['array', [['link', FOLDER]]],
      [`${P}parent`]: ['link', parent],
      [`${P}name`]: ['string', name],
      [`${P}expiresAt`]: ['timestamp', 1790000000000],
    } satisfies TypedProps);

  beforeAll(async () => {
    node = await startServer();

    for (const person of [owner, guest]) {
      await person.do('signIn', await secret(), false);
      await person.do('connect', node.serverUrl);
    }

    drive = await owner.do('createDrive', 'Shared');
  });

  afterAll(async () => {
    await owner.do('close');
    await guest.do('close');
    await node?.stop();
  });

  it('opens a drive only after the invite, which works once', async () => {
    const before = await guest.ask('follow', drive);
    expect(before.error?.kind).toBe('unauthorized');

    const origin = new URL(node.serverUrl).origin;
    const token = await owner.do('inviteToken', drive, true, null, 1, origin);
    const joined = await guest.do('acceptInvite', token);
    expect(joined).toEqual({ target: drive, write: true });
    await guest.do('follow', drive);

    const late = new Person();
    await late.do('signIn', await secret(), false);
    await late.do('connect', node.serverUrl);
    const refused = await late.ask('acceptInvite', token);
    expect(refused.error?.kind).toBe('unauthorized');
    await late.do('close');
  });

  it('shows the edits of one to the other, with their datatypes', async () => {
    const first = await folder(drive, 'First');
    const second = await folder(drive, 'Second');
    await vi.waitFor(async () => {
      // After the ontology a new drive comes with.
      const children = await guest.do('childSubjects', drive, 10);
      expect(children.slice(-2)).toEqual([first, second]);
    }, 10_000);

    guest.events.length = 0;
    await owner.do('saveChanges', first, { [`${P}name`]: ['string', 'A'] }, []);
    await vi.waitFor(async () => {
      const { props } = await guest.do('getResource', first);
      expect(props[`${P}name`]).toEqual(['string', 'A']);
      expect(props[`${P}expiresAt`]).toEqual(['timestamp', 1790000000000]);
      expect(props[`${P}createdAt`]?.[0]).toBe('timestamp');
    }, 10_000);
    expect(guest.events).toContain(`changed ${first}`);

    await owner.do('destroyResource', first);
    await vi.waitFor(async () => {
      expect((await guest.ask('getResource', first)).error?.kind).toBe(
        'notFound',
      );
    }, 10_000);
  });

  it('keeps one conversation, and only the author edits a comment', async () => {
    const about = await folder(drive, 'Talk');
    const id = await owner.do('postComment', about, 'one');
    await vi.waitFor(
      async () => expect(await guest.do('readComments', about)).toHaveLength(1),
      10_000,
    );
    await guest.do('postComment', about, 'two', null, id);
    await vi.waitFor(async () => {
      const read = await owner.do('readComments', about);
      expect(read.map((c: any) => [c.text, c.mine])).toEqual([
        ['one', true],
        ['two', false],
      ]);
      expect(read[1].reply_to).toBe(id);
    }, 10_000);
    expect((await guest.ask('editComment', id, 'x')).error?.kind).toBe(
      'unauthorized',
    );
  });

  it('gives each upload its own File, also of the same bytes', async () => {
    const a = (await owner.upload(drive, 'a.txt', 'same')).ok;
    const b = (await owner.upload(drive, 'b.txt', 'same')).ok;
    expect(a).not.toBe(b);
    await vi.waitFor(
      async () => expect(await guest.read(b)).toBe('same'),
      10_000,
    );
  });

  it('drops an edit the server refuses', async () => {
    const own = await owner.do('createDrive', 'Read only');
    const token = await owner.do(
      'inviteToken',
      own,
      false,
      null,
      1,
      new URL(node.serverUrl).origin,
    );
    await guest.do('acceptInvite', token);
    await guest.do('follow', own);
    const edit = await guest.ask(
      'saveChanges',
      own,
      { [`${P}name`]: ['string', 'Mine'] },
      [],
    );
    expect(edit.error?.kind).toBe('unauthorized');
    const { props } = await guest.do('getResource', own);
    expect(props[`${P}name`]).toEqual(['string', 'Read only']);
  });
});
