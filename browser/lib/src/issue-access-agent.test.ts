import { describe, expect, it, vi } from 'vitest';
import { Agent } from './agent.js';
import type { Commit } from './commit.js';
import {
  grantedTargetsOf,
  issueAccessAgent,
  revokeAccessAgent,
} from './issue-access-agent.js';
import { core } from './ontologies/core.js';
import { dataBrowser } from './ontologies/dataBrowser.js';
import { server } from './ontologies/server.js';
import { sameAgent } from './subject.js';
import { mockLocalPersistence, testStore } from './test-store.js';

async function createWorkspace(
  store: Awaited<ReturnType<typeof testStore>>['store'],
  owner: string,
  name: string,
) {
  const drive = await store.newResource({
    noParent: true,
    isA: server.classes.drive,
    propVals: {
      [core.properties.name]: name,
      [core.properties.read]: [owner],
      [core.properties.write]: [owner],
    },
  });
  await drive.save();

  return drive;
}

describe('issueAccessAgent', () => {
  it('mints a new agent without switching the signed-in session', async () => {
    const { store, agentDID } = await testStore();
    const drive = await createWorkspace(store, agentDID, 'Notes');

    const issued = await issueAccessAgent(store, {
      name: 'Raycast',
      write: false,
      targets: [drive.subject],
    });

    expect(store.getAgent()?.subject).toBe(agentDID);
    expect(issued.subject).toMatch(/^atomic:agent:/);
    expect(issued.subject).not.toBe(agentDID);

    const profile = await store.getResource(issued.subject);
    expect(profile.get(core.properties.name)).toBe('Raycast');
    expect(profile.get(core.properties.isA)).toEqual([core.classes.agent]);
    expect(profile.get(core.properties.publicKey)).toBeTruthy();

    const read = drive.get(core.properties.read) as string[];
    const write = drive.get(core.properties.write) as string[];
    expect(read).toContain(issued.subject);
    expect(write).not.toContain(issued.subject);
    expect(write).toContain(agentDID);
  });

  it('parents the key and clears `new` so the App keys list can see it', async () => {
    const { store, agentDID } = await testStore();
    const drive = await createWorkspace(store, agentDID, 'Notes');
    const folder = await store.newResource({
      parent: drive.subject,
      propVals: {
        [core.properties.name]: 'App keys',
      },
    });
    await folder.save();

    const issued = await issueAccessAgent(store, {
      name: 'Raycast',
      write: false,
      targets: [drive.subject],
      parent: folder.subject,
    });

    const profile = await store.getResource(issued.subject);
    expect(profile.new).toBe(false);
    expect(profile.get(core.properties.parent)).toBe(folder.subject);
    expect(profile.get(core.properties.name)).toBe('Raycast');
  });

  it('signs the key profile with the new key and the grants as the person', async () => {
    const { store, agentDID, posted } = await testStore();
    const drive = await createWorkspace(store, agentDID, 'Notes');
    const folder = await store.newResource({
      parent: drive.subject,
      propVals: { [core.properties.name]: 'App identities' },
    });
    await folder.save();
    posted.length = 0;

    const issued = await issueAccessAgent(store, {
      name: 'Notes (app)',
      write: true,
      targets: [drive.subject],
      parent: folder.subject,
    });

    // The server accepts an Agent resource only from the key it names, also
    // when it is filed under a folder the person may write to.
    const profileCommits = posted.filter(c => c.subject === issued.subject);
    expect(profileCommits.length).toBeGreaterThan(0);

    for (const commit of profileCommits) {
      expect(sameAgent(commit.signer, issued.subject)).toBe(true);
    }

    const grantCommits = posted.filter(c => c.subject === drive.subject);
    expect(grantCommits.length).toBeGreaterThan(0);

    for (const commit of grantCommits) {
      expect(commit.signer).toBe(agentDID);
    }

    expect(store.getAgent()?.subject).toBe(agentDID);
    expect(store.signerFor(issued.subject)?.subject).toBe(agentDID);
    expect(await grantedTargetsOf(store, issued.subject)).toEqual([
      drive.subject,
    ]);
  });

  it('round-trips the secret to a working agent', async () => {
    const { store, agentDID } = await testStore();
    const drive = await createWorkspace(store, agentDID, 'Notes');

    const issued = await issueAccessAgent(store, {
      name: 'CLI',
      write: true,
      targets: [drive.subject],
    });

    const fromSecret = Agent.fromSecret(issued.secret, 'js');
    expect(fromSecret.subject).toBe(issued.subject);
    expect(await fromSecret.sign('hello')).toMatch(/./);

    const write = drive.get(core.properties.write) as string[];
    expect(write).toContain(issued.subject);
  });

  it('refuses to mint without a name, targets, or a signed-in agent', async () => {
    const { store, agentDID } = await testStore();
    const drive = await createWorkspace(store, agentDID, 'Notes');

    await expect(
      issueAccessAgent(store, {
        name: '   ',
        write: false,
        targets: [drive.subject],
      }),
    ).rejects.toThrow('name');

    await expect(
      issueAccessAgent(store, {
        name: 'Raycast',
        write: false,
        targets: [],
      }),
    ).rejects.toThrow('resource');

    store.setAgent(undefined);
    await expect(
      issueAccessAgent(store, {
        name: 'Raycast',
        write: false,
        targets: [drive.subject],
      }),
    ).rejects.toThrow('signed out');
  });
});

describe('revokeAccessAgent', () => {
  it('removes the key from every workspace and leaves its Agent resource alone', async () => {
    const { store, agentDID, posted } = await testStore();
    const notes = await createWorkspace(store, agentDID, 'Notes');
    const photos = await createWorkspace(store, agentDID, 'Photos');

    const issued = await issueAccessAgent(store, {
      name: 'Raycast',
      write: false,
      targets: [notes.subject, photos.subject],
    });
    expect(photos.get(core.properties.read) as string[]).toContain(
      issued.subject,
    );
    posted.length = 0;

    await revokeAccessAgent(store, issued.subject, [notes.subject]);

    expect(notes.get(core.properties.read) as string[]).not.toContain(
      issued.subject,
    );
    // Recorded on the key, so revoked without the caller naming it.
    expect(photos.get(core.properties.read) as string[]).not.toContain(
      issued.subject,
    );
    expect(notes.get(core.properties.write) as string[]).toContain(agentDID);

    // Only the key may edit its Agent resource, so the person does not try.
    expect(posted.filter(c => c.subject === issued.subject)).toEqual([]);
    const profile = await store.getResource(issued.subject);
    expect(profile.get(core.properties.name)).toBe('Raycast');
  });

  it('grants a folder without putting the key on the workspace', async () => {
    const { store, agentDID } = await testStore();
    const drive = await createWorkspace(store, agentDID, 'Notes');
    const folder = await store.newResource({
      parent: drive.subject,
      isA: dataBrowser.classes.folder,
      propVals: {
        [core.properties.name]: 'Project notes',
        [core.properties.write]: [agentDID],
      },
    });
    await folder.save();

    const issued = await issueAccessAgent(store, {
      name: 'Raycast',
      write: false,
      targets: [folder.subject],
    });

    expect(folder.get(core.properties.read) as string[]).toContain(
      issued.subject,
    );
    expect(drive.get(core.properties.read) as string[]).not.toContain(
      issued.subject,
    );
    expect(await grantedTargetsOf(store, issued.subject)).toEqual([
      folder.subject,
    ]);

    // Revoke with no caller list — the recorded folder grant must still die.
    const report = await revokeAccessAgent(store, issued.subject, []);
    expect(report.revoked).toEqual([folder.subject]);
    expect(report.failed).toEqual([]);

    const afterFolder = await store.getResource(folder.subject);
    expect(afterFolder.get(core.properties.read) as string[]).not.toContain(
      issued.subject,
    );
  });
});

describe('revokeAccessAgent reports what it actually did', () => {
  it('does not claim success while a workspace still grants the key', async () => {
    const { store, agentDID } = await testStore();
    const reachable = await createWorkspace(store, agentDID, 'Notes');
    const issued = await issueAccessAgent(store, {
      name: 'Raycast',
      write: true,
      targets: [reachable.subject],
    });

    // A workspace this device cannot load — the shape of a drive on a server
    // that is down, or one the session no longer has rights to read.
    const unreachable = 'did:ad:workspace-that-cannot-be-loaded';

    const report = await revokeAccessAgent(store, issued.subject, [
      reachable.subject,
      unreachable,
    ]);

    expect(report.revoked).toEqual([reachable.subject]);
    expect(report.failed.map(f => f.target)).toEqual([unreachable]);
  });

  it('confirms every target clear', async () => {
    const { store, agentDID } = await testStore();
    const one = await createWorkspace(store, agentDID, 'Notes');
    const two = await createWorkspace(store, agentDID, 'Projects');
    const issued = await issueAccessAgent(store, {
      name: 'Raycast',
      write: true,
      targets: [one.subject, two.subject],
    });

    const report = await revokeAccessAgent(store, issued.subject, [
      one.subject,
      two.subject,
    ]);

    expect(report.failed).toEqual([]);
    expect(report.revoked.sort()).toEqual([one.subject, two.subject].sort());

    for (const drive of [one, two]) {
      const after = await store.getResource(drive.subject);
      expect(after.getSubjects(core.properties.read)).not.toContain(
        issued.subject,
      );
      expect(after.getSubjects(core.properties.write)).not.toContain(
        issued.subject,
      );
    }
  });

  it('reports a target that never granted the key as untouched', async () => {
    const { store, agentDID } = await testStore();
    const granted = await createWorkspace(store, agentDID, 'Notes');
    const other = await createWorkspace(store, agentDID, 'Unrelated');
    const issued = await issueAccessAgent(store, {
      name: 'Raycast',
      write: false,
      targets: [granted.subject],
    });

    const report = await revokeAccessAgent(store, issued.subject, [
      granted.subject,
      other.subject,
    ]);

    expect(report.revoked).toEqual([granted.subject]);
    expect(report.untouched).toEqual([other.subject]);
    expect(report.failed).toEqual([]);
  });
});

/** Nothing for `subject` may stay queued, nor signable by the person. */
function expectNothingLeftFor(
  store: Awaited<ReturnType<typeof testStore>>['store'],
  agentDID: string,
  subject: string,
) {
  expect(store.outbox.getEntry(subject)).toBeUndefined();
  expect(store.outbox.pending().map(e => e.subject)).not.toContain(subject);
  expect(store.resources.get(subject)).toBeUndefined();
  expect(store.signerFor(subject)?.subject).toBe(agentDID);
}

/** The agent subject `issueAccessAgent` is about to publish, once it does. */
function watchNewAgent(
  store: Awaited<ReturnType<typeof testStore>>['store'],
  then?: () => void,
) {
  const seen: string[] = [];
  const newResource = store.newResource.bind(store);
  vi.spyOn(store, 'newResource').mockImplementation(async opts => {
    const resource = await newResource(opts);

    if (opts?.subject) {
      seen.push(opts.subject);
      then?.();
    }

    return resource;
  });

  return seen;
}

// The server accepts an Agent resource only from its own key, which
// `issueAccessAgent` holds only while it runs. A commit for it that is merely
// queued would drain after that, signed by the person, and be refused forever.
describe('issuing a key that cannot reach the server', () => {
  it('refuses up front while a hosted store is offline', async () => {
    const { store, agentDID, posted } = await testStore();
    const drive = await createWorkspace(store, agentDID, 'Apps');
    const folder = await store.newResource({
      parent: drive.subject,
      isA: [dataBrowser.classes.folder],
      propVals: { [core.properties.name]: 'App identities' },
    });
    await folder.save();
    posted.length = 0;

    store.setServerConnected(false);
    mockLocalPersistence(store);
    const created = watchNewAgent(store);

    await expect(
      issueAccessAgent(store, {
        name: 'Tracker (app)',
        write: true,
        targets: [drive.subject],
        parent: folder.subject,
      }),
    ).rejects.toThrow('needs a connection to the server');

    expect(created).toEqual([]);
    expect(store.outbox.pending()).toEqual([]);
    expect(drive.get(core.properties.write) as string[]).toEqual([agentDID]);

    store.setServerConnected(true);
    await store.syncDirtyResources();
    expect(posted).toEqual([]);
  });

  it('takes the published profile back when what precedes the grant fails', async () => {
    const { store, agentDID, posted } = await testStore();
    const drive = await createWorkspace(store, agentDID, 'Apps');
    const created = watchNewAgent(store);

    await expect(
      issueAccessAgent(store, {
        name: 'Tracker (app)',
        write: true,
        targets: [drive.subject],
        beforeGrant: async () => {
          throw new Error('a part failed');
        },
      }),
    ).rejects.toThrow('a part failed');

    expect(created).toHaveLength(1);
    expectNothingLeftFor(store, agentDID, created[0]);
    const own = posted.filter(c => c.subject === created[0]);
    expect(own.at(-1)).toMatchObject({ destroy: true, signer: created[0] });
    expect(drive.get(core.properties.write) as string[]).toEqual([agentDID]);
  });

  it('drops the queued profile when the connection goes during the save', async () => {
    const { store, agentDID, posted } = await testStore();
    const drive = await createWorkspace(store, agentDID, 'Apps');
    mockLocalPersistence(store);
    // Online when asked, gone by the time the profile is saved.
    const created = watchNewAgent(store, () => store.setServerConnected(false));

    await expect(
      issueAccessAgent(store, {
        name: 'Tracker (app)',
        write: true,
        targets: [drive.subject],
      }),
    ).rejects.toThrow('needs a connection to the server');

    expect(created).toHaveLength(1);
    expectNothingLeftFor(store, agentDID, created[0]);

    store.setServerConnected(true);
    await store.syncDirtyResources();
    expect(posted.filter(c => c.subject === created[0])).toEqual([]);
  });

  it('drops the queued profile when its commit is not acknowledged', async () => {
    const { store, agentDID, posted, postCommitSpy } = await testStore();
    const drive = await createWorkspace(store, agentDID, 'Apps');
    mockLocalPersistence(store);
    const created = watchNewAgent(store);

    const post = postCommitSpy.getMockImplementation()!;
    postCommitSpy.mockImplementation(async (commit: Commit) => {
      if (created.includes(commit.subject)) {
        throw new TypeError('Failed to fetch');
      }

      return post(commit);
    });

    await expect(
      issueAccessAgent(store, {
        name: 'Tracker (app)',
        write: true,
        targets: [drive.subject],
      }),
    ).rejects.toThrow();

    expect(created).toHaveLength(1);
    expectNothingLeftFor(store, agentDID, created[0]);

    postCommitSpy.mockImplementation(post);
    store.setServerConnected(true);
    await store.syncDirtyResources();
    expect(posted.filter(c => c.subject === created[0])).toEqual([]);
  });

  it('still works offline on an unhosted drive, signed by the new key', async () => {
    const { store, agentDID } = await testStore({ inMemory: true });
    store.setServerConnected(false);
    const drive = await store.createDrive('Apps', { unhosted: true });
    const folder = await store.newResource({
      parent: drive.subject,
      isA: [dataBrowser.classes.folder],
      propVals: { [core.properties.name]: 'App identities' },
    });
    await folder.save();

    const settled: Commit[] = [];
    const log = store.logUnhostedCommitSettled.bind(store);
    vi.spyOn(store, 'logUnhostedCommitSettled').mockImplementation(commit => {
      settled.push(commit);

      return log(commit);
    });

    const issued = await issueAccessAgent(store, {
      name: 'Tracker (app)',
      write: true,
      targets: [drive.subject],
      parent: folder.subject,
    });

    // Signed at save time, while the key was held: when this drive is later
    // hosted or synced, the commit already carries the key's own signature.
    const own = settled.filter(c => c.subject === issued.subject);
    expect(own.length).toBeGreaterThan(0);

    for (const commit of own) {
      expect(sameAgent(commit.signer, issued.subject)).toBe(true);
    }

    const grants = settled.filter(c => c.subject === drive.subject);
    expect(grants.length).toBeGreaterThan(0);
    expect(grants.every(c => c.signer === agentDID)).toBe(true);
    expect(store.outbox.pending()).toEqual([]);
    expect(store.signerFor(issued.subject)?.subject).toBe(agentDID);
    expect(await grantedTargetsOf(store, issued.subject)).toEqual([
      drive.subject,
    ]);
  });
});
