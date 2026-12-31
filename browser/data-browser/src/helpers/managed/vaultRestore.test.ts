// @wc-ignore-file
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { LoroDoc, LoroList } from 'loro-crdt';
import { core, dataBrowser } from '@tomic/react';
import {
  newTopLevelSubjects,
  restoreDriveToSnapshot,
  revertDocToSnapshot,
} from './vaultRestore';
import {
  readVaultSnapshot,
  type VaultBlobDb,
  type VaultCapableDb,
} from './vault';

vi.mock('loro-crdt', () => import('loro-crdt/nodejs'));
vi.mock('@tomic/react', async importOriginal => ({
  ...(await importOriginal<typeof import('@tomic/react')>()),
  enableLoro: async () => undefined,
}));

const PARENT = core.properties.parent;
const NAME = core.properties.name;
const TRASH = dataBrowser.properties.trashFolder;

function docWith(props: Record<string, string | string[]>, peer: string) {
  const doc = new LoroDoc();

  doc.setPeerId(peer as `${number}`);
  const map = doc.getMap('properties');

  for (const [k, v] of Object.entries(props)) {
    if (typeof v === 'string') {
      map.set(k, v);
      continue;
    }

    const list = map.setContainer(k, new LoroList());
    for (const item of v) list.push(item);
  }

  doc.commit();

  return doc;
}

const props = (doc: LoroDoc) =>
  doc.getMap('properties').toJSON() as Record<string, string>;

describe('revertDocToSnapshot', () => {
  it('writes the older state as a new change on top of the newer history', () => {
    const doc = docWith({ [NAME]: 'Plan' }, '1');
    const snapshot = doc.export({ mode: 'snapshot' });
    const before = doc.oplogVersion().toJSON().get('1')!;

    doc.getMap('properties').set(NAME, 'Plan v2');
    doc.getMap('properties').set(PARENT, 'drive');
    doc.getText('body').insert(0, 'later words');
    doc.commit();

    const result = revertDocToSnapshot(doc, snapshot);

    expect(result).toEqual({ changed: true, imported: false });
    expect(props(doc)).toEqual({ [NAME]: 'Plan' });
    expect(doc.getText('body').toString()).toBe('');
    // New operations, not a rewind: history only grew.
    expect(doc.oplogVersion().toJSON().get('1')!).toBeGreaterThan(before + 1);
  });

  it('does nothing when the doc already equals the snapshot', () => {
    const doc = docWith({ [NAME]: 'Same' }, '1');
    const frontiers = doc.frontiers();

    expect(revertDocToSnapshot(doc, doc.export({ mode: 'snapshot' }))).toEqual({
      changed: false,
      imported: false,
    });
    expect(doc.frontiers()).toEqual(frontiers);
  });

  it('works from a shallow (current-state-only) snapshot', () => {
    const doc = docWith({ [NAME]: 'Old' }, '1');
    doc.getMap('properties').set(NAME, 'Older still');
    doc.getMap('properties').set(NAME, 'Kept');
    doc.commit();
    const shallow = doc.export({
      mode: 'shallow-snapshot',
      frontiers: doc.frontiers(),
    });

    doc.getMap('properties').set(NAME, 'Newer');
    doc.commit();

    expect(revertDocToSnapshot(doc, shallow).changed).toBe(true);
    expect(props(doc)[NAME]).toBe('Kept');
  });

  it('imports the snapshot first when the doc lacks its operations', () => {
    const origin = docWith({ [NAME]: 'Theirs' }, '1');
    const snapshot = origin.export({ mode: 'snapshot' });
    const doc = new LoroDoc();

    doc.setPeerId('2');
    doc.getMap('properties').set(PARENT, 'drive');
    doc.commit();

    expect(revertDocToSnapshot(doc, snapshot)).toEqual({
      changed: true,
      imported: true,
    });
    expect(props(doc)).toEqual({ [NAME]: 'Theirs' });
  });

  it('can be undone by reverting to the state it replaced', () => {
    const doc = docWith({ [NAME]: 'A' }, '1');
    const first = doc.export({ mode: 'snapshot' });

    doc.getMap('properties').set(NAME, 'B');
    doc.commit();
    const second = doc.export({ mode: 'snapshot' });

    revertDocToSnapshot(doc, first);
    revertDocToSnapshot(doc, second);

    expect(props(doc)[NAME]).toBe('B');
  });
});

describe('newTopLevelSubjects', () => {
  it('keeps new resources whose parent is not new itself', () => {
    const parents: Record<string, string> = {
      folder: 'drive',
      child: 'folder',
      loose: 'drive',
    };

    expect(
      newTopLevelSubjects(
        ['drive', 'old', 'folder', 'child', 'loose'],
        new Set(['drive', 'old']),
        s => parents[s],
      ),
    ).toEqual(['folder', 'loose']);
  });
});

/** A live resource backed by a real doc, as much of `Resource` as is used. */
function liveResource(subject: string, doc: LoroDoc) {
  const resource = {
    subject,
    saves: 0,
    getLoroDoc: () => doc,
    sealPendingEdits: () => doc.commit(),
    markDirty: vi.fn(),
    clearLoroSaveCursor: vi.fn(),
    get: (prop: string) => doc.getMap('properties').get(prop),
    set: async (prop: string, value: string) => {
      doc.getMap('properties').set(prop, value);
      doc.commit();
    },
    remove: (prop: string) => {
      doc.getMap('properties').delete(prop);
      doc.commit();
    },
    save: async () => {
      resource.saves++;
    },
  };

  return resource;
}

const PSEUDONYM = 'pseudo';
const DEVICE = '03'.repeat(32);

/** A database that writes `DEVICE` and has seen all the vault reports of it. */
const vaultLane: VaultCapableDb['vaultLane'] = (_drive, lanes) => ({
  lane: DEVICE,
  segment: lanes[DEVICE] ?? 0,
});
const KEY = new Uint8Array(32).fill(7);
const CKPT_KEY = `vault/${PSEUDONYM}/checkpoints/ckpt-000002.loro`;

describe('restoreDriveToSnapshot', () => {
  beforeEach(() => {
    vi.stubEnv('VITE_MANAGED_PORTAL_URL', 'https://control.test');
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  /**
   * The snapshot: a drive with a note and a folder. Since then the note was
   * edited, the folder was trashed, a new page appeared (with a child) and an
   * untouched page stayed. A page the snapshot has was never loaded here.
   */
  function scenario() {
    const trash = 'trash';
    const snap = {
      drive: docWith({ [NAME]: 'Drive' }, '1'),
      note: docWith({ [NAME]: 'Note', [PARENT]: 'drive' }, '2'),
      folder: docWith({ [NAME]: 'Folder', [PARENT]: 'drive' }, '3'),
      same: docWith({ [NAME]: 'Same', [PARENT]: 'drive' }, '4'),
      gone: docWith({ [NAME]: 'Gone', [PARENT]: 'drive' }, '5'),
    };
    const state = new Map(
      Object.entries(snap).map(([k, d]) => [k, d.export({ mode: 'snapshot' })]),
    );
    // The live docs continue the same histories.
    const live = Object.fromEntries(
      ['drive', 'note', 'folder', 'same', 'gone'].map(k => {
        const d = new LoroDoc();

        d.import(state.get(k)!);

        return [k, d];
      }),
    );

    live.drive.getMap('properties').set(TRASH, trash);
    live.drive.getMap('properties').set(NAME, 'Renamed drive');
    live.note.getMap('properties').set(NAME, 'Note, edited');
    live.folder.getMap('properties').set('trashedFrom', 'drive');
    live.folder.getMap('properties').set(PARENT, trash);
    Object.values(live).forEach(d => d.commit());
    const added = docWith({ [NAME]: 'New page', [PARENT]: 'drive' }, '8');
    const addedChild = docWith({ [NAME]: 'Child', [PARENT]: 'added' }, '9');
    const trashFolder = docWith({ [NAME]: 'Trash', [PARENT]: 'drive' }, '7');

    const resources: Record<string, ReturnType<typeof liveResource>> = {
      ...Object.fromEntries(
        Object.entries(live).map(([k, d]) => [k, liveResource(k, d)]),
      ),
      gone: liveResource('gone', live.gone),
      added: liveResource('added', added),
      addedChild: liveResource('addedChild', addedChild),
      trash: liveResource(trash, trashFolder),
    };
    const trashed: string[] = [];
    const store = {
      getResource: async (s: string) => resources[s],
      mergeFromLocalDatabase: vi.fn(),
      notifyBulkApplied: vi.fn(),
      trash: vi.fn(async (s: string) => {
        trashed.push(s);

        return true;
      }),
    };
    const db: VaultCapableDb = {
      vaultExport: vi.fn(),
      vaultCommitSegment: vi.fn(),
      vaultLane,
      vaultPullPlan: vi.fn(),
      vaultImport: vi.fn(async () => ({
        packsRead: 1,
        resourcesRestored: 1,
        changedSubjects: ['gone'],
        tombstonesApplied: 0,
        objectsSkipped: 0,
        objectsUnreadable: 0,
      })),
    };
    const scratch = {
      vaultImport: vi.fn(async () => ({
        packsRead: 1,
        outOfScope: 0,
        resourcesRestored: 5,
        tombstonesApplied: 0,
        objectsSkipped: 0,
        objectsUnreadable: 0,
      })),
      // The built-in vocabulary is there before the import and is not the drive.
      allSubjects: vi
        .fn()
        .mockReturnValueOnce(['builtin'])
        .mockReturnValue(['builtin', ...Object.keys(snap)]),
      getLoroSnapshot: (s: string) =>
        state.get(s) ?? (s === 'builtin' ? new Uint8Array([1]) : null),
      free: vi.fn(),
    };

    return { store, db, scratch, resources, trashed, state };
  }

  function mockVault() {
    vi.spyOn(globalThis, 'fetch').mockImplementation(async input => {
      const url = String(input);

      if (url.endsWith('/state'))
        return new Response(
          JSON.stringify({
            lanes: {},
            checkpoints: [
              { id: 'snap-1', checkpoint_n: 1, checkpoint_object_id: 'o1' },
              { id: 'snap-2', checkpoint_n: 2, checkpoint_object_id: 'o2' },
            ],
          }),
        );
      if (url.endsWith('/objects'))
        return new Response(
          JSON.stringify([
            { object_id: 'o1', object_key: CKPT_KEY.replace('2', '1') },
            { object_id: 'o2', object_key: CKPT_KEY },
          ]),
        );
      if (url.endsWith('/download-urls'))
        return new Response(
          JSON.stringify({
            downloads: [
              {
                object_id: 'o2',
                object_key: CKPT_KEY,
                url: 'https://s3.test/o2',
              },
            ],
          }),
        );

      return new Response(new Uint8Array([9, 9]));
    });
  }

  const run = (
    s: ReturnType<typeof scenario>,
    listed: string[],
    afterImport = [...listed, 'gone'],
  ) => {
    let enumerations = 0;

    return restoreDriveToSnapshot({
      store: s.store as never,
      db: s.db,
      drive: 'drive',
      drivePseudonym: PSEUDONYM,
      driveKey: KEY,
      keyEpoch: 1,
      snapshotId: 'snap-2',
      openScratchDb: async () => s.scratch,
      listDriveSubjects: async () =>
        enumerations++ === 0 ? listed : afterImport,
    });
  };

  it('maps the snapshot id to its checkpoint object and reads only that', async () => {
    mockVault();
    const s = scenario();
    const read = await readVaultSnapshot({
      driveSubject: 'drive',
      drivePseudonym: PSEUDONYM,
      snapshotId: 'snap-2',
      driveKey: KEY,
      keyEpoch: 1,
      openScratchDb: async () => s.scratch,
    });

    expect(read.sealed.map(o => o.objectKey)).toEqual([CKPT_KEY]);
    expect([...read.state.keys()].sort()).toEqual(
      ['drive', 'folder', 'gone', 'note', 'same'].sort(),
    );
    expect(s.scratch.vaultImport).toHaveBeenCalledWith(
      KEY,
      1,
      PSEUDONYM,
      'scratch',
      [{ objectKey: CKPT_KEY, sealed: new Uint8Array([9, 9]) }],
      'drive',
    );
    expect(s.scratch.free).toHaveBeenCalled();
  });

  it('reads a checkpoint in parts with its parts, and no other checkpoint’s', async () => {
    const part = (n: number, i: number) =>
      `vault/${PSEUDONYM}/checkpoints/ckpt-00000${n}.image/00000${i}`;
    const listed = [
      { object_id: 'o1', object_key: CKPT_KEY.replace('2', '1') },
      { object_id: 'p10', object_key: part(1, 0) },
      { object_id: 'o2', object_key: CKPT_KEY },
      { object_id: 'p20', object_key: part(2, 0) },
      { object_id: 'p21', object_key: part(2, 1) },
    ];
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = String(input);

      if (url.endsWith('/state'))
        return new Response(
          JSON.stringify({
            lanes: {},
            checkpoints: [
              { id: 'snap-2', checkpoint_n: 2, checkpoint_object_id: 'o2' },
            ],
          }),
        );
      if (url.endsWith('/objects')) return new Response(JSON.stringify(listed));

      if (url.endsWith('/download-urls')) {
        const { object_ids } = JSON.parse(String(init?.body)) as {
          object_ids: string[];
        };

        return new Response(
          JSON.stringify({
            downloads: listed
              .filter(o => object_ids.includes(o.object_id))
              .map(o => ({ ...o, url: `https://s3.test/${o.object_id}` })),
          }),
        );
      }

      return new Response(new TextEncoder().encode(url.slice(-3)));
    });
    const s = scenario();
    const read = await readVaultSnapshot({
      driveSubject: 'drive',
      drivePseudonym: PSEUDONYM,
      snapshotId: 'snap-2',
      driveKey: KEY,
      keyEpoch: 1,
      openScratchDb: async () => s.scratch,
    });

    expect(read.sealed.map(o => o.objectKey)).toEqual([
      part(2, 0),
      part(2, 1),
      CKPT_KEY,
    ]);
    expect(read.sealed.map(o => new TextDecoder().decode(o.sealed))).toEqual([
      'p20',
      'p21',
      '/o2',
    ]);
  });

  it('refuses a snapshot that is no longer stored', async () => {
    mockVault();
    const s = scenario();

    await expect(
      readVaultSnapshot({
        driveSubject: 'drive',
        drivePseudonym: PSEUDONYM,
        snapshotId: 'gone',
        driveKey: KEY,
        keyEpoch: 1,
        openScratchDb: async () => s.scratch,
      }),
    ).rejects.toThrow(/no longer stored/);
  });

  it('reverts changed resources, untrashes, trashes the new and imports the missing', async () => {
    mockVault();
    const s = scenario();

    const outcome = await run(s, [
      'drive',
      'note',
      'folder',
      'same',
      'added',
      'addedChild',
      'trash',
    ]);

    const text = (k: string, p: string) => s.resources[k].get(p);

    // Edited and renamed back.
    expect(text('note', NAME)).toBe('Note');
    expect(text('drive', NAME)).toBe('Drive');
    // Untrashed: its parent is the snapshot's again.
    expect(text('folder', PARENT)).toBe('drive');
    expect(s.resources.folder.get('trashedFrom')).toBeUndefined();
    // The Trash folder the drive points at is kept, not reverted away.
    expect(text('drive', TRASH)).toBe('trash');
    // Untouched resources are not rewritten.
    expect(s.resources.same.saves).toBe(0);
    // New since the snapshot: only the top one moves, the Trash itself and the
    // child ride along.
    expect(s.trashed).toEqual(['added']);
    // Nothing is hard-deleted.
    expect(s.db.vaultImport).toHaveBeenCalledTimes(1);
    expect(outcome.reverted).toBe(3);
    expect(outcome.tombstonesApplied).toBe(1);
    // 'gone' was not on this device, so it came from the checkpoint object, not
    // read as this device's lane: it may have been permanently deleted here.
    expect(s.db.vaultImport).toHaveBeenCalledWith(
      KEY,
      1,
      PSEUDONYM,
      '',
      [{ objectKey: CKPT_KEY, sealed: new Uint8Array([9, 9]) }],
      'drive',
    );
    expect(s.store.mergeFromLocalDatabase).toHaveBeenCalledWith(
      ['gone'],
      [],
      [],
    );
    expect(outcome.packsRead).toBe(1);
  });

  it('keeps accompanying profiles out of the drive tree during rollback', async () => {
    mockVault();
    const s = scenario();
    s.state.set('did:ad:agent:owner', s.state.get('same')!);
    s.scratch.allSubjects.mockReturnValue([...s.state.keys()]);

    const result = await run(s, [
      'drive',
      'note',
      'folder',
      'same',
      'atomic:agent:member',
    ]);

    expect(result.resourcesRestored).toBe(4);
    expect(s.trashed).toEqual([]);
  });

  it('matches legacy and current resource IDs without importing or trashing the same item', async () => {
    mockVault();
    const s = scenario();
    s.state.set('did:ad:item', s.state.get('same')!);
    s.scratch.allSubjects.mockReturnValue([...s.state.keys()]);
    s.resources['atomic:item'] = s.resources.same;

    await run(s, [
      'drive',
      'note',
      'folder',
      'same',
      'gone',
      'atomic:item?view=a#section',
    ]);

    expect(s.db.vaultImport).not.toHaveBeenCalled();
    expect(s.trashed).toEqual([]);
  });

  /** `outside` is what the scoped read leaves out of the snapshot. */
  function leaveOut(s: ReturnType<typeof scenario>, outside: string[]) {
    const all = [...s.state.keys()];
    let imported: string[] = [];
    s.scratch.allSubjects.mockReset();
    s.scratch.allSubjects.mockImplementation(() => ['builtin', ...imported]);
    s.scratch.free.mockImplementation(() => {
      imported = [];
    });
    s.scratch.vaultImport.mockImplementation(async (...args: unknown[]) => {
      imported = args[5] ? all.filter(id => !outside.includes(id)) : all;

      return {
        packsRead: 1,
        objectsUnreadable: 0,
        resourcesRestored: imported.length,
        tombstonesApplied: 0,
        objectsSkipped: 0,
        outOfScope: args[5] ? outside.length : 0,
      };
    });
  }

  it('refuses a checkpoint from another drive before writing to the live database', async () => {
    mockVault();
    const s = scenario();
    leaveOut(s, [...s.state.keys()]);
    await expect(run(s, ['drive', 'added'])).rejects.toThrow(/snapshot/i);
    expect(s.store.trash).not.toHaveBeenCalled();
    expect(s.db.vaultImport).not.toHaveBeenCalled();
  });

  it('rolls back past a document with an old drive stamp, and leaves that document alone', async () => {
    mockVault();
    const s = scenario();
    leaveOut(s, ['same']);
    vi.mocked(s.db.vaultImport).mockResolvedValue({
      packsRead: 1,
      resourcesRestored: 1,
      changedSubjects: ['gone'],
      tombstonesApplied: 0,
      objectsSkipped: 0,
      objectsUnreadable: 0,
      outOfScope: 1,
    });
    const before = s.resources.same.get(NAME);

    await run(
      s,
      ['drive', 'note', 'folder', 'same', 'added', 'trash'],
      ['drive', 'note', 'folder', 'same', 'added', 'trash', 'gone'],
    );

    expect(s.resources.note.get(NAME)).toBe('Note');
    expect(s.trashed).toEqual(['added']);
    expect(s.resources.same.get(NAME)).toBe(before);
  });

  it('refuses a snapshot without its drive root before changing the drive', async () => {
    mockVault();
    const s = scenario();
    s.state.delete('drive');
    await expect(
      run(s, ['drive', 'note', 'folder', 'same', 'gone', 'added']),
    ).rejects.toThrow(/snapshot/i);
    expect(s.store.trash).not.toHaveBeenCalled();
    expect(s.resources.note.get(NAME)).toBe('Note, edited');
  });

  it('does not touch the live store when every resource is still here', async () => {
    mockVault();
    const s = scenario();

    await run(s, ['drive', 'note', 'folder', 'same', 'gone']);

    expect(s.db.vaultImport).toHaveBeenCalledTimes(0);
  });

  it('preserves added parents if a snapshot resource could not be saved', async () => {
    mockVault();
    const s = scenario();

    await s.resources.note.set(PARENT, 'added');

    s.resources.note.save = async () => {
      throw new Error('no write access');
    };

    await expect(
      run(s, ['drive', 'note', 'folder', 'same', 'added']),
    ).rejects.toThrow(
      /1 items could not be restored \(note: no write access\)/,
    );
    expect(s.store.trash).not.toHaveBeenCalled();
    // The other snapshot resources still went through.
    expect(s.resources.folder.get(PARENT)).toBe('drive');
  });

  it('preserves new items when the checkpoint did not recover a missing item', async () => {
    mockVault();
    const s = scenario();
    const listed = ['drive', 'note', 'folder', 'same', 'added'];

    await expect(run(s, listed, listed)).rejects.toThrow(/missing/i);
    expect(s.store.trash).not.toHaveBeenCalled();
    expect(s.resources.note.get(NAME)).toBe('Note, edited');
  });

  it('preserves new items when their parent relationships cannot be read', async () => {
    mockVault();
    const s = scenario();
    const read = s.store.getResource;

    s.store.getResource = async subject => {
      if (subject === 'added') throw new Error('resource unavailable');

      return read(subject);
    };

    await expect(
      run(s, [
        'drive',
        'note',
        'folder',
        'same',
        'gone',
        'added',
        'addedChild',
      ]),
    ).rejects.toThrow('added: resource unavailable');
    expect(s.store.trash).not.toHaveBeenCalled();
  });

  /**
   * The snapshot picker ends here (`useVaultBackup.restore(snapshotId)`). The
   * resources come back from the snapshot's checkpoint, and the file bytes
   * those resources name come back from the vault's sealed file objects, even
   * though the plain restore path is not the one running.
   */
  it('also brings back the file bytes and plugin Releases the snapshot references', async () => {
    const HASH = 'ab'.repeat(32);
    const PACKAGE = 'ef'.repeat(32);
    const releases = new Map([
      ['release-1', JSON.stringify({ package: PACKAGE })],
      ['release-2', JSON.stringify({ source: 'no package' })],
    ]);
    const OTHER = 'cd'.repeat(32);
    const BLOB_ID = 'ee'.repeat(32);
    const WHOLE = '12'.repeat(32);
    const CHUNK = '34'.repeat(32);
    const CHUNK_ID = 'ff'.repeat(32);
    const CHUNKS = 'https://atomicdata.dev/properties/chunks';
    const chunkKey = `vault/${PSEUDONYM}/blobs/${CHUNK_ID}/000000`;
    const blobKey = `vault/${PSEUDONYM}/blobs/${BLOB_ID}/000000`;
    const BLOB = 'https://atomicdata.dev/properties/blob';
    const INTERNAL_ID = 'https://atomicdata.dev/properties/internalId';
    const snapDocs = {
      drive: docWith({ [NAME]: 'Drive' }, '1'),
      file: docWith(
        {
          [NAME]: 'photo.png',
          [PARENT]: 'drive',
          [BLOB]: `https://example/blob/${HASH}`,
          [INTERNAL_ID]: HASH,
        },
        '2',
      ),
      // In chunks, by the virtual drive: the whole is in no vault.
      film: docWith(
        {
          [NAME]: 'film.mov',
          [PARENT]: 'drive',
          [BLOB]: `did:ad:blob:${WHOLE}`,
          [INTERNAL_ID]: WHOLE,
          [CHUNKS]: [`atomic:blob:${CHUNK}`, `did:ad:blob:${CHUNK}`],
        },
        '3',
      ),
    };
    const state = new Map(
      Object.entries(snapDocs).map(([k, d]) => [
        k,
        d.export({ mode: 'snapshot' }),
      ]),
    );
    const scratch = {
      vaultImport: vi.fn(async () => ({
        packsRead: 1,
        resourcesRestored: 2,
        tombstonesApplied: 0,
        objectsSkipped: 0,
        objectsUnreadable: 0,
      })),
      allSubjects: vi
        .fn()
        .mockReturnValueOnce(['builtin'])
        .mockReturnValue(['builtin', 'drive', 'file', 'film']),
      getLoroSnapshot: (s: string) =>
        state.get(s) ?? (s === 'builtin' ? new Uint8Array([1]) : null),
      vaultReleases: vi.fn(async () => releases),
      free: vi.fn(),
    };
    // The device's drive still has the live resources, but not the file's bytes.
    const resources = {
      drive: liveResource('drive', snapDocs.drive),
      file: liveResource('file', snapDocs.file),
      film: liveResource('film', snapDocs.film),
    };
    const store = {
      getResource: async (s: string) => resources[s as never],
      trash: vi.fn(),
    };
    const local = new Map<string, Uint8Array>();
    const db: VaultCapableDb & VaultBlobDb = {
      vaultExport: vi.fn(),
      vaultCommitSegment: vi.fn(),
      vaultLane,
      vaultPullPlan: vi.fn(),
      vaultImport: vi.fn(),
      vaultFileChunks: vi.fn(async () => {
        throw new Error('a snapshot restore wants the snapshot files');
      }),
      vaultBlobPresent: vi.fn(async (h: string) => local.has(h)),
      vaultBlobOpen: vi.fn(),
      vaultBlobChunk: vi.fn(),
      vaultBlobClose: vi.fn(),
      vaultBlobRestore: vi.fn(
        async (_k, _e, id: string, chunks: Uint8Array[], wanted: string[]) => {
          // Stands for the Rust open + plain-BLAKE3 match.
          const hash = { [BLOB_ID]: HASH, [CHUNK_ID]: CHUNK }[id];

          if (!hash || !wanted.includes(hash)) {
            return { status: 'unreferenced' as const };
          }

          local.set(hash, chunks[0]);

          return { status: 'restored' as const, hash };
        },
      ),
    };

    const keyOf: Record<string, string> = {
      o2: CKPT_KEY,
      b0: `vault/${PSEUDONYM}/blobs/${OTHER}/000000`,
      b1: blobKey,
      b2: chunkKey,
    };

    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = String(input);

      if (url.endsWith('/state'))
        return new Response(
          JSON.stringify({
            lanes: {},
            checkpoints: [
              { id: 'snap-2', checkpoint_n: 2, checkpoint_object_id: 'o2' },
            ],
          }),
        );
      if (url.endsWith('/objects'))
        return new Response(
          JSON.stringify([
            { object_id: 'o2', object_key: CKPT_KEY, kind: 'checkpoint' },
            // A file the snapshot never referenced is opened and dropped.
            {
              object_id: 'b0',
              object_key: `vault/${PSEUDONYM}/blobs/${OTHER}/000000`,
              kind: 'blob',
            },
            { object_id: 'b1', object_key: blobKey, kind: 'blob' },
            { object_id: 'b2', object_key: chunkKey, kind: 'blob' },
          ]),
        );

      if (url.endsWith('/download-urls')) {
        const ids = JSON.parse(String(init?.body)).object_ids as string[];

        return new Response(
          JSON.stringify({
            downloads: ids.map(id => ({
              object_id: id,
              object_key: keyOf[id],
              url: `https://s3.test/${id}`,
            })),
          }),
        );
      }

      return new Response(
        new Uint8Array(url.endsWith('/b1') ? [7, 7, 7] : [9, 9]),
      );
    });

    const outcome = await restoreDriveToSnapshot({
      store: store as never,
      db,
      drive: 'drive',
      drivePseudonym: PSEUDONYM,
      driveKey: KEY,
      keyEpoch: 1,
      snapshotId: 'snap-2',
      openScratchDb: async () => scratch,
      sealReleases: (_key, _epoch, sealed) => {
        expect(sealed).toBe(releases);

        return new Uint8Array([42]);
      },
      listDriveSubjects: async () => ['drive', 'file', 'film'],
    });

    expect(outcome.blobs).toEqual({
      restored: 2,
      present: 0,
      // The package: wanted, and not among the stored files here.
      missing: 1,
      unreadable: 0,
    });
    expect(db.vaultImport).toHaveBeenCalledWith(
      expect.any(Uint8Array),
      1,
      'fetched-releases',
      expect.any(String),
      [{ objectKey: expect.any(String), sealed: new Uint8Array([42]) }],
    );
    // Ends with the file's bytes on this device.
    expect([...local.keys()].sort()).toEqual([CHUNK, HASH]);
    expect(db.vaultBlobRestore).toHaveBeenCalledWith(
      KEY,
      1,
      BLOB_ID,
      [expect.any(Uint8Array)],
      [HASH, WHOLE, CHUNK, PACKAGE],
    );
  });
});
