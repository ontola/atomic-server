/** The bridge as Dart calls it: two people on one real server. */
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { Agent, AtomicError, ErrorType, Store } from '@tomic/lib';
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

  public get connected() {
    return this.web.isConnected();
  }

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

/** The network of one page: its sockets can be cut and kept from opening. */
class Network extends WebSocket {
  public static readonly open = new Set<Network>();
  public static down = false;

  public constructor(url: string | URL, protocols?: string | string[]) {
    // Port 9 is `discard`: nothing answers.
    super(Network.down ? 'ws://127.0.0.1:9' : url, protocols);
    Network.open.add(this);
  }

  public static cut() {
    Network.down = true;
    for (const socket of Network.open) socket.close();
    Network.open.clear();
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

  it('connects again after closing, also when a data browser is offline', async () => {
    const kept = new Map<string, string>();
    vi.stubGlobal('localStorage', {
      getItem: (key: string) => kept.get(key) ?? null,
      setItem: (key: string, value: string) => kept.set(key, value),
      removeItem: (key: string) => kept.delete(key),
    });

    try {
      const person = new Person();
      await person.do('signIn', await secret(), false);
      await person.do('connect', node.serverUrl);
      await person.do('close');
      expect(kept.has('ws-disconnected')).toBe(false);
      await person.do('connect', node.serverUrl);
      await person.do('close');

      kept.set('ws-disconnected', '1');
      await person.do('connect', node.serverUrl);
      await person.do('close');
      expect(kept.get('ws-disconnected')).toBe('1');
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('refuses writes while offline, then catches up', async () => {
    vi.stubGlobal('WebSocket', Network);
    const away = new Person();

    try {
      await away.do('signIn', await secret(), false);
      await away.do('connect', node.serverUrl);
      const origin = new URL(node.serverUrl).origin;
      const token = await owner.do('inviteToken', drive, true, null, 1, origin);
      await away.do('acceptInvite', token);

      // Followed on its own, without its drive.
      const shared = await owner.do('createDrive', 'Other');
      const alone = await folder(shared, 'Alone');
      const other = await owner.do('inviteToken', alone, true, null, 1, origin);
      await away.do('acceptInvite', other);
      await away.do('follow', alone);

      const gone = await folder(shared, 'Gone');
      const last = await owner.do('inviteToken', gone, true, null, 1, origin);
      await away.do('acceptInvite', last);
      await away.do('follow', gone);
      const inside = await folder(gone, 'Inside');
      await vi.waitFor(() => away.do('follow', inside), 10_000);

      const item = await folder(drive, 'Item');
      // Two callers at once: both wait for the whole drive.
      await Promise.all([
        away.do('follow', drive),
        away.do('follow', drive).then(() => away.do('getResource', item)),
      ]);

      Network.cut();
      await vi.waitFor(() => expect(away.connected).toBe(false), 10_000);

      const name = { [`${P}name`]: ['string', 'Offline'] };
      const destroyed = await away.ask('destroyResource', item);
      expect(destroyed.error?.kind).toBe('network');
      const saved = await away.ask('saveChanges', item, name, []);
      expect(saved.error?.kind).toBe('network');
      const { props } = await away.do('getResource', item);
      expect(props[`${P}name`]).toEqual(['string', 'Item']);

      const renamed = { [`${P}name`]: ['string', 'Meanwhile'] };
      await owner.do('saveChanges', item, renamed, []);
      await owner.do('saveChanges', alone, renamed, []);
      await owner.do('destroyResource', gone);
      Network.down = false;
      await vi.waitFor(() => expect(away.connected).toBe(true), 40_000);

      for (const subject of [gone, inside]) {
        const { error } = await away.ask('getResource', subject);
        expect(error?.kind).toBe('notFound');
        expect(away.events).toContain(`destroyed ${subject}`);
      }

      for (const subject of [item, alone]) {
        const now = await away.do('getResource', subject);
        expect(now.props[`${P}name`]).toEqual(['string', 'Meanwhile']);
      }
    } finally {
      Network.down = false;
      await away.do('close');
      vi.unstubAllGlobals();
    }
  });

  it('waits for a busy server', async () => {
    const item = await folder(drive, 'Busy');

    const busyOnce = () => {
      const busy = new AtomicError('Busy', ErrorType.Server);
      busy.retryAfterMs = 300;

      return vi
        .spyOn(Store.prototype, 'postCommit')
        .mockRejectedValueOnce(busy);
    };

    const post = busyOnce();

    try {
      const name = { [`${P}name`]: ['string', 'Later'] };
      await owner.do('saveChanges', item, name, []);
      const { props } = await owner.do('getResource', item);
      expect(props[`${P}name`]).toEqual(['string', 'Later']);
      busyOnce();
      await owner.do('destroyResource', item);
      expect(post.mock.calls.length).toBeGreaterThanOrEqual(4);
    } finally {
      post.mockRestore();
    }

    await vi.waitFor(async () => {
      const { error } = await guest.ask('getResource', item);
      expect(error?.kind).toBe('notFound');
    }, 10_000);
  });

  it('drops an edit or a delete the server refuses', async () => {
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

    const item = await folder(own, 'Item');
    await vi.waitFor(() => guest.do('getResource', item), 10_000);
    const gone = await guest.ask('destroyResource', item);
    expect(gone.error?.kind).toBe('unauthorized');
    expect((await guest.do('getResource', item)).subject).toBe(item);
    expect(await guest.do('childSubjects', own, 10)).toContain(item);
  });
});
