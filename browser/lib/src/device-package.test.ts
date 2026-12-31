import { deflateRawSync } from 'node:zlib';
import { describe, expect, it, vi } from 'vitest';
import { subresourceIntegrity } from './catalog-app.js';
import {
  installCatalogPackage,
  publishCatalogPackage,
  updateCatalogPackage,
} from './catalog-package.js';
import {
  deviceReleaseSource,
  deviceViewClasses,
  readViewPackage,
} from './device-package.js';
import { Datatype } from './datatypes.js';
import { core } from './ontologies/core.js';
import { server } from './ontologies/server.js';
import {
  installRelease,
  publishZipRelease,
  updateInstallationRelease,
} from './plugin-install.js';
import { readZipEntries } from './read-zip.js';
import { StoreEvents } from './store.js';
import { testStore } from './test-store.js';

/** A zip as archivers write it: local headers, central directory, end record. */
function zip(files: Record<string, string>, deflate = false): Uint8Array {
  const locals: Buffer[] = [];
  const central: Buffer[] = [];
  let offset = 0;

  for (const [name, text] of Object.entries(files)) {
    const raw = Buffer.from(text);
    const data = deflate ? deflateRawSync(raw) : raw;
    // From "version needed" up to and including the extra field's length.
    const shared = Buffer.alloc(26);
    shared.writeUInt16LE(20, 0);
    shared.writeUInt16LE(deflate ? 8 : 0, 4);
    shared.writeUInt32LE(data.length, 14);
    shared.writeUInt32LE(raw.length, 18);
    shared.writeUInt16LE(name.length, 22);
    const local = Buffer.concat([
      Buffer.from('PK\x03\x04'),
      shared,
      Buffer.from(name),
      data,
    ]);
    const tail = Buffer.alloc(14);
    tail.writeUInt32LE(offset, 10);
    central.push(
      Buffer.concat([
        Buffer.from('PK\x01\x02\x14\x00'),
        shared,
        tail,
        Buffer.from(name),
      ]),
    );
    locals.push(local);
    offset += local.length;
  }

  const directory = Buffer.concat(central);
  const end = Buffer.alloc(22);
  end.write('PK\x05\x06', 'latin1');
  end.writeUInt16LE(central.length, 8);
  end.writeUInt16LE(central.length, 10);
  end.writeUInt32LE(directory.length, 12);
  end.writeUInt32LE(offset, 16);

  return new Uint8Array(Buffer.concat([...locals, directory, end]));
}

const PACKAGE = {
  'plugin.json': '{"name":"syncables","viewClasses":["https://example.com/P"]}',
  'ui.js': 'export function view() {}',
};

it('takes the ui.js out of a zip it publishes, and passes it on when installed', async () => {
  const { store } = await testStore();
  const saved: unknown[] = [];
  store.on(StoreEvents.AppCodeSaved, (...args) => saved.push(args));
  const { id, subject, code } = await publishZipRelease(
    store,
    'atomic:drive',
    new Blob([zip(PACKAGE, true) as Uint8Array<ArrayBuffer>]),
    {},
    (async () =>
      Response.json({
        id: 'blake3:zip',
        subject: 'https://example.com/releases/blake3:zip',
        release: {},
      })) as unknown as typeof fetch,
  );
  expect(new TextDecoder().decode(code)).toBe(PACKAGE['ui.js']);

  const release = { url: subject, id, code };
  const installation = await installRelease(store, {
    drive: 'atomic:drive',
    release,
    name: 'syncables',
    grants: [],
  });
  await updateInstallationRelease(store, installation, { release, grants: [] });
  // One whose code this page never had.
  await updateInstallationRelease(store, installation, {
    release: { url: subject, id },
    grants: [],
  });
  expect(saved).toEqual([
    [installation, code, undefined],
    [installation, code, undefined],
  ]);
});

describe('readViewPackage', () => {
  it.each([false, true])(
    'reads a view package (deflated: %s)',
    async deflate => {
      expect(await readViewPackage(zip(PACKAGE, deflate))).toEqual({
        manifest: { name: 'syncables', viewClasses: ['https://example.com/P'] },
        source: 'export function view() {}',
      });
    },
  );

  it('refuses a package with server code, or without a view', async () => {
    await expect(
      readViewPackage(zip({ ...PACKAGE, 'plugin.wasm': 'x' })),
    ).rejects.toThrow('runs code on a server');
    await expect(readViewPackage(zip({ 'plugin.json': '{}' }))).rejects.toThrow(
      'no ui.js',
    );
  });

  it.each(['network', 'storage', 'full-drive-access', 'extended-fuel'])(
    'refuses the server-only permission %s',
    async permission => {
      await expect(
        readViewPackage(
          zip({
            ...PACKAGE,
            'plugin.json': JSON.stringify({
              name: 'syncables',
              permissions: [{ permission: 'custom-view' }, { permission }],
            }),
          }),
        ),
      ).rejects.toThrow(`asks for '${permission}'`);
    },
  );

  it('refuses what is not a zip', async () => {
    await expect(readZipEntries(new Uint8Array(40), ['a'])).rejects.toThrow(
      'not a zip',
    );
    await expect(readZipEntries(new Uint8Array(3), ['a'])).rejects.toThrow(
      'not a zip',
    );
  });
});

describe('a package installed in a drive no server hosts', () => {
  const setup = async () => {
    const { store, posted } = await testStore({ inMemory: true });
    // Deleting for good needs the database an in-memory store does not have.
    vi.spyOn(store, 'destroyLocalResource').mockImplementation(async commit =>
      store.removeResource(commit.subject),
    );
    const { subject: drive } = await store.createDrive('Here', {
      personal: false,
      unhosted: true,
    });

    const publish = async (version: string) => {
      const bytes = zip({
        'plugin.json': JSON.stringify({
          name: 'syncables',
          namespace: 'ontola',
          permissions: [{ permission: 'custom-view' }],
          viewClasses: ['https://example.com/P'],
        }),
        'ui.js': `export const version = '${version}';`,
      });

      return publishCatalogPackage(store, {
        drive,
        pkg: {
          id: 'syncables',
          name: 'Syncables',
          version,
          package: 'https://catalog.test/p.zip',
          integrity: await subresourceIntegrity(bytes, 'sha256'),
        },
        transport: (async () =>
          new Response(bytes as BodyInit)) as unknown as typeof fetch,
      });
    };

    const releases = async () =>
      store.localDriveSubjects(
        drive,
        core.properties.isA,
        server.classes.release,
      );

    return { store, posted, drive, publish, releases };
  };

  it('runs only while active, and keeps one Release across updates', async () => {
    const { store, posted, drive, publish, releases } = await setup();
    const saved: unknown[] = [];
    store.on(StoreEvents.AppCodeSaved, (...args) => saved.push(args));
    const subject = await installCatalogPackage(store, {
      drive,
      published: await publish('1.0.0'),
      grants: ['custom-view'],
    });
    const [first] = await releases();
    const source = await deviceReleaseSource(store, subject);
    expect(source).toContain('1.0.0');
    expect(saved).toEqual([[subject, source, undefined]]);
    expect(await deviceViewClasses(store, subject)).toEqual([
      'https://example.com/P',
    ]);

    await updateCatalogPackage(store, {
      drive,
      subject,
      published: await publish('2.0.0'),
      grants: ['custom-view'],
    });
    const left = await releases();
    expect(left).toHaveLength(1);
    expect(left).not.toContain(first);
    const updated = await deviceReleaseSource(store, subject);
    expect(updated).toContain('2.0.0');
    expect(saved.slice(1)).toEqual([[subject, updated, undefined]]);

    const installation = await store.getResource(subject);

    for (const status of ['paused', 'revoked', 'draft']) {
      await installation.set(
        server.properties.installationStatus,
        status,
        false,
        Datatype.STRING,
      );
      await expect(deviceReleaseSource(store, subject)).rejects.toThrow(
        `This app is ${status}`,
      );
      expect(await deviceViewClasses(store, subject)).toEqual([]);
    }

    installation.remove(server.properties.installationStatus);
    await expect(deviceReleaseSource(store, subject)).rejects.toThrow(
      'does not run',
    );
    // Nothing in the drive went to a server.
    expect(posted.filter(c => store.isUnhostedSubject(c.subject))).toEqual([]);
  });

  it('leaves no Release behind when the Installation is not saved', async () => {
    const { store, drive, publish, releases } = await setup();
    const published = await publish('1.0.0');
    const create = store.newResource.bind(store);
    vi.spyOn(store, 'newResource').mockImplementation((async (
      options: Parameters<typeof create>[0],
    ) => {
      if (options?.isA === server.classes.installation)
        throw new Error('disk full');

      return create(options);
    }) as typeof store.newResource);
    await expect(
      installCatalogPackage(store, {
        drive,
        published,
        grants: ['custom-view'],
      }),
    ).rejects.toThrow('disk full');
    expect(await releases()).toEqual([]);
  });
});
