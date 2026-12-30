import { LoroDoc, LoroList } from 'loro-crdt';
import { describe, it, vi } from 'vitest';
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
import { testStore } from './test-store.js';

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
    ['wins from every other peer', '18446744073709551614', 1],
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

    const real = oldHome(kim, '18446744073709551614');
    receive(one, subject, real);
    receive(two, subject, real);
    receive(one, subject, docOf(two.resources.get(subject)!));

    const twice = home.getLoroDoc()!.getMap('properties').get(drives);
    expect((twice as LoroList).toJSON()).toHaveLength(4);
    expect(listed(home)).toEqual([...REAL[drives], made.subject]);

    // Taken off, both are gone.
    await home.set(drives, REAL[drives]);
    expect((twice as LoroList).toJSON()).toEqual(REAL[drives]);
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
