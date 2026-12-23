import { deflateRawSync } from 'node:zlib';
import { describe, expect, it } from 'vitest';
import { readViewPackage } from './device-package.js';
import { readZipEntries } from './read-zip.js';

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

  it('refuses what is not a zip', async () => {
    await expect(readZipEntries(new Uint8Array(40), ['a'])).rejects.toThrow(
      'not a zip',
    );
    await expect(readZipEntries(new Uint8Array(3), ['a'])).rejects.toThrow(
      'not a zip',
    );
  });
});
