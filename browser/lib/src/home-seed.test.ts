import { LoroDoc, LoroList } from 'loro-crdt';
import { describe, it, vi, type ExpectStatic } from 'vitest';
import { Agent } from './agent.js';
import { encodeB64, decodeB64 } from './base64.js';
import {
  generateKeyPair,
  JSCryptoProvider,
  takeNewKey,
} from './CryptoProvider.js';
import { encodeGenesisCert, privateDriveCert } from './genesis.js';
import { buildHomeSeed } from './home-seed.js';
import { core } from './ontologies/core.js';
import { server } from './ontologies/server.js';
import type { Resource } from './resource.js';
import type { Store } from './store.js';
import { mockLocalPersistence, testStore } from './test-store.js';

const { name, description, read, write, sharedWithMe } = core.properties;
const { drives } = server.properties;
const FRIEND = 'atomic:agent:friend';

/** One person, with a store per device. */
async function person() {
  const { privateKey, publicKey } = await generateKeyPair();
  const did = `atomic:agent:${publicKey}`;

  return {
    did,
    publicKey,
    /** `newKey`: the device where the person started. */
    device: async (newKey = false, subject = did): Promise<Store> => {
      const { store } = await testStore();
      const agent = new Agent(new JSCryptoProvider(privateKey), subject);
      store.setAgent(agent);
      if (!newKey) takeNewKey(publicKey);

      return store;
    },
  };
}

const docOf = (home: Resource): Uint8Array =>
  home.getLoroDoc()!.export({ mode: 'snapshot' });

const receive = (store: Store, subject: string, loroBytes: Uint8Array) =>
  store.applyIncoming({
    subject,
    loroBytes,
    source: 'ws-sync-push',
    forceNotify: true,
  });

const REAL = {
  [name]: 'Kims Home',
  [description]: 'my own words',
  [drives]: ['atomic:work', 'atomic:club'],
  [sharedWithMe]: ['atomic:folder'],
};

/** The home as versions up to 0.42 write it, under a chosen Loro peer. */
function oldHome(
  { did, publicKey }: { did: string; publicKey: string },
  peer?: `${number}`,
): Uint8Array {
  const doc = new LoroDoc();
  if (peer) doc.setPeerId(peer);
  const map = doc.getMap('properties');

  const set = (prop: string, value: string | string[]) => {
    if (typeof value === 'string') {
      map.set(prop, value);

      return;
    }

    const list = map.setContainer(prop, new LoroList());

    for (const item of value) list.push(item);
  };

  set(
    'https://atomicdata.dev/properties/genesis',
    encodeB64(encodeGenesisCert(privateDriveCert(decodeB64(publicKey)))),
  );
  set(core.properties.isA, [server.classes.drive]);
  set(name, REAL[name]);
  set(write, [did, FRIEND]);
  set(read, [did, FRIEND]);
  set(description, REAL[description]);
  set(drives, REAL[drives]);
  set(sharedWithMe, REAL[sharedWithMe]);
  doc.commit({ message: did });

  return doc.export({ mode: 'snapshot' });
}

const listed = (home: Resource) => home.getSubjects(drives);

describe('a private drive made while the real one is elsewhere', () => {
  for (const [title, peer, runs] of [
    ['loses from every other peer', '1', 1],
    ['wins from every other peer', '18446744000000000000', 1],
    ['has a random peer', undefined, 20],
  ] as const) {
    it(`gives way to a home that ${title}`, async ({ expect }) => {
      for (let run = 0; run < runs; run++) {
        const kim = await person();
        const store = await kim.device();
        const real = oldHome(kim, peer);

        const made = await store.createDrive('My drive 2', { personal: false });
        const subject = await store.privateDriveSubject();
        const home = store.resources.get(subject)!;
        // Offline the person sees the drive on the list right away.
        expect(home.get(name)).toBe('My drive');
        expect(listed(home)).toEqual([subject, made.subject]);

        const fresh = docOf(home);
        receive(store, subject, real);

        const expected = {
          ...REAL,
          [read]: [kim.did, FRIEND],
          [write]: [kim.did, FRIEND],
          [drives]: [...REAL[drives], made.subject],
        };
        for (const [prop, value] of Object.entries(expected))
          expect(home.get(prop), prop).toEqual(value);

        // The other way around: the device with the real home gets this one.
        const other = await kim.device();
        receive(other, subject, real);
        receive(other, subject, fresh);
        for (const [prop, value] of Object.entries(expected))
          expect(other.resources.get(subject)!.get(prop), prop).toEqual(value);
      }
    });
  }

  it('is the same on a device with an older secret', async ({ expect }) => {
    const kim = await person();
    const old = await kim.device(false, `did:ad:agent:${kim.publicKey}`);
    const recent = await kim.device();
    const homes = [
      await old.ensurePrivateDrive(),
      await recent.ensurePrivateDrive(),
    ];
    const subject = homes[0].subject;
    const seeds = homes.map(home => home.getLoroDoc()!);

    for (const prop of [read, write]) {
      const [a, b] = seeds.map(
        doc => (doc.getMap('properties').get(prop) as LoroList).id,
      );
      expect(a).toBe(b);
    }

    // Shared on one device, and still so after the two have synced.
    homes[0].push(read, [FRIEND]);
    receive(recent, subject, docOf(homes[0]));
    receive(old, subject, docOf(homes[1]));
    for (const home of homes) expect(home.get(read)).toEqual([kim.did, FRIEND]);
  });

  it('lists a drive once when two tabs move it at the same time', async ({
    expect,
  }) => {
    const kim = await person();
    const one = await kim.device();
    const two = await kim.device();
    const { subject } = await one.ensurePrivateDrive();
    const made = await one.createDrive('My drive 2', { personal: false });
    const home = one.resources.get(subject)!;
    receive(two, subject, docOf(home));

    const real = oldHome(kim, '18446744000000000000');
    receive(one, subject, real);
    receive(two, subject, real);
    receive(one, subject, docOf(two.resources.get(subject)!));

    const list = home.getLoroDoc()!.getMap('properties').get(drives);
    expect((list as LoroList).toJSON()).toHaveLength(3);
    expect(listed(home)).toEqual([...REAL[drives], made.subject]);

    // Taken off, it stays off.
    await home.set(drives, REAL[drives]);
    expect((list as LoroList).toJSON()).toEqual(REAL[drives]);
  });

  it('shares its lists with a home another device made the same way', async ({
    expect,
  }) => {
    for (let run = 0; run < 20; run++) {
      const kim = await person();
      const [a, b] = [await kim.device(run % 2 === 0), await kim.device()];
      const one = await a.createDrive('One', { personal: false });
      const two = await b.createDrive('Two', { personal: false });
      const subject = await a.privateDriveSubject();
      const [homeA, homeB] = [a, b].map(s => s.resources.get(subject)!);

      receive(a, subject, docOf(homeB));
      receive(b, subject, docOf(homeA));

      for (const home of [homeA, homeB])
        expect([...listed(home)].sort()).toEqual(
          [subject, one.subject, two.subject].sort(),
        );
    }
  });

  it('lists a drive once when two devices receive the real home', async ({
    expect,
  }) => {
    const kim = await person();
    const [a, b] = [await kim.device(), await kim.device()];
    const made = await a.createDrive('Made', { personal: false });
    const subject = await a.privateDriveSubject();
    const fresh = docOf(a.resources.get(subject)!);
    const real = oldHome(kim);

    for (const store of [a, b]) {
      receive(store, subject, fresh);
      receive(store, subject, real);
    }

    const [homeA, homeB] = [a, b].map(s => s.resources.get(subject)!);
    receive(a, subject, docOf(homeB));
    receive(b, subject, docOf(homeA));

    for (const home of [homeA, homeB])
      expect(listed(home)).toEqual([...REAL[drives], made.subject]);
  });

  it('gives way to the name chosen for a new identity', async ({ expect }) => {
    for (let run = 0; run < 20; run++) {
      const kim = await person();
      const first = await kim.device(true);
      const home = await first.ensurePrivateDrive("Kim's Drive");
      const second = await kim.device();
      const remade = await second.ensurePrivateDrive('A Drive');

      receive(second, home.subject, docOf(home));
      expect(remade.get(name)).toBe("Kim's Drive");
    }
  });

  it('still lists the drive after a reload before the real home arrives', async ({
    expect,
  }) => {
    const kim = await person();
    const store = await kim.device();
    const made = await store.createDrive('My drive 2', { personal: false });
    const subject = await store.privateDriveSubject();
    const stored = docOf(store.resources.get(subject)!);

    const reloaded = await kim.device();
    receive(reloaded, subject, stored);
    receive(reloaded, subject, oldHome(kim));

    expect(listed(reloaded.resources.get(subject)!)).toContain(made.subject);
  });

  it('does not list a drive again that was taken off the list', async ({
    expect,
  }) => {
    const kim = await person();
    const store = await kim.device();
    const kept = await store.createDrive('Kept', { personal: false });
    const early = await store.createDrive('Early', { personal: false });
    const late = await store.createDrive('Late', { personal: false });
    const home = store.resources.get(await store.privateDriveSubject())!;
    const drop = (subject: string) =>
      home.set(
        drives,
        listed(home).filter(s => s !== subject),
        false,
      );

    await drop(early.subject);
    const fresh = docOf(home);
    receive(store, home.subject, oldHome(kim));
    expect(listed(home)).toContain(late.subject);
    expect(listed(home)).not.toContain(early.subject);

    await drop(late.subject);
    await home.save();

    // Neither the old copy nor a reload brings it back.
    receive(store, home.subject, fresh);
    const reloaded = await kim.device();
    receive(reloaded, home.subject, docOf(home));
    receive(reloaded, home.subject, fresh);

    for (const s of [store, reloaded]) {
      const now = listed(s.resources.get(home.subject)!);
      expect(now).toContain(kept.subject);
      expect(now).not.toContain(late.subject);
      expect(now).not.toContain(early.subject);
    }
  });

  it('leaves a drive off that the phone app took off the list', async ({
    expect,
  }) => {
    const kim = await person();
    const store = await kim.device(true);
    const kept = await store.createDrive('Kept', { personal: false });
    const gone = await store.createDrive('Gone', { personal: false });
    const home = store.resources.get(await store.privateDriveSubject())!;

    // It writes a new list instead of editing the one that is there.
    const phone = new LoroDoc();
    phone.import(docOf(home));
    const list = phone
      .getMap('properties')
      .setContainer(drives, new LoroList());

    for (const item of [home.subject, kept.subject]) list.push(item);
    phone.commit();

    // Made here before the phone's list arrives.
    const later = await store.createDrive('Later', { personal: false });
    receive(store, home.subject, phone.export({ mode: 'snapshot' }));

    expect(listed(home)).toEqual([home.subject, kept.subject, later.subject]);
    expect(listed(home)).not.toContain(gone.subject);
  });

  it('keeps what an invite shared next to what was shared before', async ({
    expect,
  }) => {
    for (let run = 0; run < 20; run++) {
      const kim = await person();
      const store = await kim.device();
      const home = await store.ensurePrivateDrive("Kim's Drive");
      home.push(sharedWithMe, ['atomic:invited'], true);
      await home.save();

      receive(store, home.subject, oldHome(kim));

      expect(home.get(sharedWithMe)).toEqual([
        'atomic:folder',
        'atomic:invited',
      ]);
      expect(home.get(name)).toBe(REAL[name]);
    }
  });

  // A read cannot be cancelled: one that was given up on still settles.
  for (const when of ['before', 'after'] as const) {
    it(`survives an abandoned read that fails ${when} the drive is made`, async ({
      expect,
    }) => {
      const kim = await person();
      const store = await kim.device();
      const failures: (() => void)[] = [];
      const failAll = () => failures.splice(0).forEach(fail => fail());
      store.injectFetch(
        () =>
          new Promise<Response>((_, reject) =>
            failures.push(() => reject(new Error('Failed to fetch'))),
          ),
      );
      const subject = await store.privateDriveSubject();
      const abandoned = store.getResource(subject).catch(() => undefined);
      await vi.waitFor(() => expect(failures).toHaveLength(1));

      if (when === 'before') {
        failAll();
        await abandoned;
      }

      const creating = store.createDrive('My drive 2', { personal: false });
      const home = store.resources.get(subject)!;
      await vi.waitFor(() => expect(listed(home)).toContain(subject));
      const failing = setInterval(failAll);
      const made = await creating;
      await abandoned;
      clearInterval(failing);

      expect(home.error).toBeUndefined();
      expect(home.isReady()).toBe(true);
      expect(listed(home)).toContain(made.subject);
    });
  }

  // Homes made with other operations would no longer share their lists. What
  // the native apps seed too has the same operations in `lib/src/home_seed.rs`.
  it('never changes the operations of a seed', ({ expect }) => {
    const ops = buildHomeSeed('atomic:home', {
      [core.properties.isA]: [server.classes.drive],
      [name]: 'My drive',
      [core.properties.write]: ['atomic:agent:me'],
      [core.properties.read]: ['atomic:agent:me'],
      [core.properties.description]: 'Your personal drive.',
    }).map(update => {
      const doc = new LoroDoc();
      doc.import(update);
      const { changes, peers } = doc.exportJsonUpdates();

      return `${peers} ${changes[0].lamport} ${changes[0].timestamp} ${JSON.stringify(changes[0].ops)}`;
    });
    expect(ops).toMatchInlineSnapshot(`
      [
        "1416179835 0 0 [{"container":"cid:root-properties:Map","content":{"type":"insert","key":"https://atomicdata.dev/properties/drives","value":"🦜:cid:0@0:List"},"counter":0},{"container":"cid:0@0:List","content":{"type":"insert","pos":0,"value":["atomic:home"]},"counter":1}]",
        "3434934089 0 0 [{"container":"cid:root-properties:Map","content":{"type":"insert","key":"https://atomicdata.dev/properties/sharedWithMe","value":"🦜:cid:0@0:List"},"counter":0}]",
        "1040205581 0 0 [{"container":"cid:root-properties:Map","content":{"type":"insert","key":"https://atomicdata.dev/properties/favorites","value":"🦜:cid:0@0:List"},"counter":0}]",
        "2000635038 0 0 [{"container":"cid:root-properties:Map","content":{"type":"insert","key":"https://atomicdata.dev/properties/isA","value":"🦜:cid:0@0:List"},"counter":0},{"container":"cid:0@0:List","content":{"type":"insert","pos":0,"value":["https://atomicdata.dev/classes/Drive"]},"counter":1}]",
        "364465489 0 0 [{"container":"cid:root-properties:Map","content":{"type":"insert","key":"https://atomicdata.dev/properties/name","value":"My drive"},"counter":0}]",
        "3253101345 0 0 [{"container":"cid:root-properties:Map","content":{"type":"insert","key":"https://atomicdata.dev/properties/write","value":"🦜:cid:0@0:List"},"counter":0},{"container":"cid:0@0:List","content":{"type":"insert","pos":0,"value":["atomic:agent:me"]},"counter":1}]",
        "1219911425 0 0 [{"container":"cid:root-properties:Map","content":{"type":"insert","key":"https://atomicdata.dev/properties/read","value":"🦜:cid:0@0:List"},"counter":0},{"container":"cid:0@0:List","content":{"type":"insert","pos":0,"value":["atomic:agent:me"]},"counter":1}]",
        "1246254023 0 0 [{"container":"cid:root-properties:Map","content":{"type":"insert","key":"https://atomicdata.dev/properties/description","value":"Your personal drive."},"counter":0}]",
      ]
    `);
  });
});

/** A home that a version up to 0.42 made again, without having the real one.
 *  Its lists hide the real ones when `wins`: Loro shows the later of two. */
function remadeHome(
  kim: { did: string; publicKey: string },
  subject: string,
  entries: string[],
  wins = false,
): Uint8Array {
  const doc = new LoroDoc();
  const map = doc.getMap('properties');
  map.set(
    'https://atomicdata.dev/properties/genesis',
    encodeB64(encodeGenesisCert(privateDriveCert(decodeB64(kim.publicKey)))),
  );
  map
    .setContainer(core.properties.isA, new LoroList())
    .push(server.classes.drive);
  for (let i = wins ? 20 : 0; i >= 0; i--) map.set(name, `My drive ${i}`);

  for (const right of [write, read])
    map.setContainer(right, new LoroList()).push(kim.did);

  map.set(description, 'Your private home');
  doc.commit({ message: kim.did });
  const list = map.setContainer(drives, new LoroList());
  for (const entry of [subject, ...entries]) list.push(entry);
  doc.commit({ message: kim.did });

  return doc.export({ mode: 'snapshot' });
}

/** What an ordinary edit of an older version or another app does to a home. */
function edit(home: Uint8Array, change: (doc: LoroDoc) => void): Uint8Array {
  const doc = new LoroDoc();
  doc.import(home);
  change(doc);
  doc.commit();

  return doc.export({ mode: 'snapshot' });
}

const drivesOf = (doc: LoroDoc) =>
  doc.getMap('properties').get(drives) as LoroList;

/** The native apps write the whole list again on every edit. */
const replaceDrives = (
  home: Uint8Array,
  entries: (now: string[]) => string[],
) =>
  edit(home, doc => {
    const next = entries(drivesOf(doc).toJSON());
    const list = doc.getMap('properties').setContainer(drives, new LoroList());
    for (const entry of next) list.push(entry);
  });

const without = (home: Uint8Array, entry: string) =>
  edit(home, doc => {
    const list = drivesOf(doc);
    list.delete((list.toJSON() as string[]).indexOf(entry), 1);
  });

describe('repairing a private drive that an older version made again', () => {
  /** A device that has merged `homes`, where every drive can be read except
   *  the ones in `gone`. */
  async function damaged(
    kim: Awaited<ReturnType<typeof person>>,
    homes: Uint8Array[],
    gone: string[] = [],
  ) {
    const store = await kim.device();
    const subject = await store.privateDriveSubject();
    for (const home of homes) receive(store, subject, home);
    // The server has nothing newer.
    mockLocalPersistence(store);
    store.registerUnhostedDrive(subject);
    const getResource = store.getResource.bind(store);
    vi.spyOn(store, 'getResource').mockImplementation(async entry => {
      const resource = await getResource(subject);

      return gone.includes(entry)
        ? ({ isReady: () => false } as typeof resource)
        : (resource as never);
    });
    const home = store.resources.get(subject)!;

    return { store, home, subject };
  }

  const same = (expect: ExpectStatic, home: Resource, entries: string[]) =>
    expect([...listed(home)].sort()).toEqual([...entries].sort());

  for (const [title, wins] of [
    ['the real lists', true],
    ['the lists made again', false],
  ] as const)
    it(`puts back what was lost when ${title} got hidden`, async ({
      expect,
    }) => {
      for (let run = 0; run < 10; run++) {
        const kim = await person();
        const subject = await (await kim.device()).privateDriveSubject();
        const homes = [
          oldHome(kim),
          remadeHome(kim, subject, ['atomic:new'], wins),
        ];
        if (run % 2) homes.reverse();
        const { store, home } = await damaged(kim, homes);
        const rights = [home.get(read), home.get(write)];
        const all = [...REAL[drives], 'atomic:new'];
        expect(listed(home)).toEqual(
          wins ? [subject, 'atomic:new'] : REAL[drives],
        );

        expect(await store.repairHome([])).toBe(true);

        expect(listed(home)).toEqual(expect.arrayContaining(all));
        expect(new Set(listed(home)).size).toBe(listed(home).length);
        expect(home.get(sharedWithMe)).toEqual(REAL[sharedWithMe]);
        expect([home.get(read), home.get(write)]).toEqual(rights);

        // A second time, or on a device that gets the result, changes nothing.
        const before = listed(home);
        await store.repairHome([]);
        const next = await damaged(kim, [docOf(home)]);
        await next.store.repairHome([]);
        expect(listed(home)).toEqual(before);
        expect(listed(next.home)).toEqual(before);
      }
    });

  it('puts back what was hidden by being made again twice', async ({
    expect,
  }) => {
    const kim = await person();
    const subject = await (await kim.device()).privateDriveSubject();
    const { store, home } = await damaged(kim, [
      oldHome(kim),
      remadeHome(kim, subject, ['atomic:one']),
      remadeHome(kim, subject, ['atomic:two', 'did:ad:one'], true),
    ]);

    await store.repairHome([]);
    same(expect, home, [subject, ...REAL[drives], 'did:ad:one', 'atomic:two']);
  });

  it('puts back what a phone edit after the damage did not have in view', async ({
    expect,
  }) => {
    const kim = await person();
    const subject = await (await kim.device()).privateDriveSubject();
    const merged = edit(oldHome(kim), doc =>
      doc.import(remadeHome(kim, subject, ['atomic:new', 'atomic:off'], true)),
    );
    const { store, home } = await damaged(kim, [
      replaceDrives(merged, now => now.filter(s => s !== 'atomic:off')),
    ]);
    same(expect, home, [subject, 'atomic:new']);

    await store.repairHome([]);
    same(expect, home, [subject, 'atomic:new', ...REAL[drives]]);
  });

  it('leaves out what the person took off the list', async ({ expect }) => {
    const kim = await person();
    const subject = await (await kim.device()).privateDriveSubject();
    const remade = remadeHome(kim, subject, ['atomic:new'], true);
    const real = oldHome(kim);

    for (const home of [
      // In the web app, and in a native app that writes the list again.
      without(real, 'atomic:club'),
      replaceDrives(real, now => now.filter(s => s !== 'atomic:club')),
      // Two such edits at the same time: one hides the other, which has it.
      edit(
        replaceDrives(real, now => now.filter(s => s !== 'atomic:club')),
        doc => doc.import(replaceDrives(real, now => [...now, 'atomic:work2'])),
      ),
    ]) {
      const { store, home: shown } = await damaged(kim, [home, remade]);
      await store.repairHome([]);
      expect(listed(shown)).toContain('atomic:work');
      expect(listed(shown)).not.toContain('atomic:club');
    }
  });

  it('leaves a list alone that a native app replaced on purpose', async ({
    expect,
  }) => {
    const kim = await person();
    const { store, home } = await damaged(kim, [
      replaceDrives(oldHome(kim), () => ['atomic:work']),
    ]);

    expect(await store.repairHome([])).toBe(true);
    expect(listed(home)).toEqual(['atomic:work']);
  });

  it('leaves out drives with a removed marker and drives that are gone', async ({
    expect,
  }) => {
    const kim = await person();
    const subject = await (await kim.device()).privateDriveSubject();
    const { store, home } = await damaged(
      kim,
      [
        oldHome(kim),
        remadeHome(kim, subject, ['atomic:a', 'atomic:b', 'atomic:c']),
      ],
      ['atomic:b'],
    );
    vi.spyOn(store, 'isDestroyed').mockImplementation(s => s === 'atomic:b');

    expect(await store.repairHome(['did:ad:a'])).toBe(true);
    expect(listed(home)).toEqual([...REAL[drives], 'atomic:c']);
  });

  it('waits while the home has no document', async ({ expect }) => {
    const kim = await person();
    const subject = await (await kim.device()).privateDriveSubject();
    const { store, home } = await damaged(kim, [
      oldHome(kim),
      remadeHome(kim, subject, ['atomic:a']),
    ]);
    const before = listed(home);
    const doc = home.getLoroDoc();
    const getDoc = vi.spyOn(home, 'getLoroDoc').mockReturnValue(undefined);
    expect(await store.repairHome([])).toBe(false);

    // Gone while the server was asked.
    getDoc.mockReturnValueOnce(doc);
    expect(await store.repairHome([])).toBe(false);
    getDoc.mockRestore();
    expect(listed(home)).toEqual(before);
  });

  it('leaves the home alone when someone else signs in meanwhile', async ({
    expect,
  }) => {
    const kim = await person();
    const subject = await (await kim.device()).privateDriveSubject();
    const { store, home } = await damaged(kim, [
      oldHome(kim),
      remadeHome(kim, subject, ['atomic:a']),
    ]);
    const before = listed(home);
    const other = (await (await person()).device()).getAgent()!;
    vi.spyOn(store, 'getResource').mockImplementation(async () => {
      store.setAgent(other);

      return home as never;
    });

    expect(await store.repairHome([])).toBe(false);
    expect(listed(home)).toEqual(before);
  });

  it('puts back a drive that is not on this device yet once it is', async ({
    expect,
  }) => {
    const kim = await person();
    const subject = await (await kim.device()).privateDriveSubject();
    const away = ['atomic:b'];
    const { store, home } = await damaged(
      kim,
      [oldHome(kim), remadeHome(kim, subject, ['atomic:a', 'atomic:b'])],
      away,
    );

    expect(await store.repairHome([])).toBe(false);
    expect(listed(home)).toEqual([...REAL[drives], 'atomic:a']);

    away.pop();
    expect(await store.repairHome([])).toBe(true);
    expect(listed(home)).toContain('atomic:b');
  });

  it('does not put back twice what is taken off after the repair', async ({
    expect,
  }) => {
    const kim = await person();
    const subject = await (await kim.device()).privateDriveSubject();
    const homes = [
      oldHome(kim),
      remadeHome(kim, subject, ['atomic:new'], true),
    ];
    const { store, home } = await damaged(kim, homes);
    await store.repairHome([]);
    await home.set(
      drives,
      listed(home).filter(s => s !== 'atomic:club'),
      false,
    );
    await home.save();

    // Not here, not on a device that repaired it before it heard, and not
    // after the phone wrote the list again.
    const other = await damaged(kim, homes);
    await other.store.repairHome([]);
    receive(other.store, subject, docOf(home));
    receive(store, subject, docOf(other.home));
    const phone = await damaged(kim, [
      replaceDrives(docOf(home), now => [...now, 'atomic:later']),
    ]);

    for (const device of [{ store, home }, other, phone]) {
      await device.store.repairHome([]);
      expect(listed(device.home)).toContain('atomic:work');
      expect(listed(device.home)).not.toContain('atomic:club');
    }
  });

  it('lists each drive once when devices repair at the same time', async ({
    expect,
  }) => {
    for (let run = 0; run < 20; run++) {
      const kim = await person();
      const subject = await (await kim.device()).privateDriveSubject();
      const homes = [
        oldHome(kim),
        remadeHome(kim, subject, ['atomic:new', 'atomic:other']),
      ];
      // The second could not read one of the drives.
      const a = await damaged(kim, homes);
      const b = await damaged(kim, [...homes].reverse(), ['atomic:other']);
      await Promise.all([a.store.repairHome([]), b.store.repairHome([])]);
      receive(a.store, subject, docOf(b.home));
      receive(b.store, subject, docOf(a.home));

      expect(listed(a.home)).toEqual(listed(b.home));
      const unique = new Set(listed(a.home));
      expect(unique.size).toBe(listed(a.home).length);
      expect([...unique]).toEqual(
        expect.arrayContaining([...REAL[drives], 'atomic:new', 'atomic:other']),
      );
    }
  });

  it('leaves off a drive that was put back by hand and then taken off', async ({
    expect,
  }) => {
    const kim = await person();
    const store = await kim.device();
    const made = await store.createDrive('Made', { personal: false });
    const subject = await store.privateDriveSubject();
    // The real home already lists it.
    const real = edit(oldHome(kim), doc => drivesOf(doc).push(made.subject));
    receive(store, subject, real);
    const home = store.resources.get(subject)!;
    expect(listed(home)).toEqual([...REAL[drives], made.subject]);

    await home.set(drives, REAL[drives], false);
    receive(store, subject, real);
    expect(listed(home)).toEqual(REAL[drives]);
  });

  it('does nothing to a home without its history', async ({ expect }) => {
    const kim = await person();
    const subject = await (await kim.device()).privateDriveSubject();
    const doc = new LoroDoc();
    doc.import(oldHome(kim));
    doc.import(remadeHome(kim, subject, ['atomic:new'], true));
    // One edit after the merge, or there is no single point to trim at.
    drivesOf(doc).push('atomic:later');
    doc.commit();
    const trimmed = doc.export({
      mode: 'shallow-snapshot',
      frontiers: doc.frontiers(),
    });
    const { store, home } = await damaged(kim, [trimmed]);
    expect(home.getLoroDoc()!.isShallow()).toBe(true);

    expect(await store.repairHome([])).toBe(true);
    expect(listed(home)).toEqual([subject, 'atomic:new', 'atomic:later']);
  });

  it('waits for the real home on a device that made one', async ({
    expect,
  }) => {
    const kim = await person();
    const store = await kim.device();
    await store.createDrive('Made', { personal: false });

    expect(await store.repairHome([])).toBe(false);
  });
});
