import { describe, expect, it } from 'vitest';
import type { StoreSyncStatus } from '@tomic/react';
import {
  describeChangesElsewhere,
  describeSyncProblem,
  offerDeclinedServer,
} from './syncProblem';

const DRIVE = 'did:ad:drive';

function status(patch: Partial<StoreSyncStatus> = {}): StoreSyncStatus {
  return {
    serverConnected: true,
    syncInProgress: false,
    pendingDirtyCount: 0,
    blockedCount: 0,
    serverUrl: 'https://n.example',
    drive: DRIVE,
    clientDbReady: true,
    clientDbAttached: true,
    ...patch,
  };
}

const base = {
  status: status(),
  refusedByServer: false,
  entries: [],
  serverName: 'n.example',
};

describe('describeSyncProblem', () => {
  it('says nothing when nothing is wrong', () => {
    expect(describeSyncProblem(base)).toBeNull();
  });

  it('asks the person to act when the server refuses the drive', () => {
    const problem = describeSyncProblem({ ...base, refusedByServer: true });

    expect(problem?.cause).toBe('you');
    expect(problem?.actions).toEqual(['connect-device', 'review-sync']);
  });

  it('has no problem to report for a drive the provider node does not host', () => {
    expect(
      describeSyncProblem({
        ...base,
        refusedByServer: true,
        unhostedOnProvider: true,
      }),
    ).toBeNull();
    expect(
      describeSyncProblem({
        ...base,
        unhostedOnProvider: true,
        entries: [
          {
            subject: 'did:ad:drive/x',
            blocked: true,
            lastAttemptError:
              'Drive did:ad:drive is not enrolled for sync on this node',
          },
        ],
      }),
    ).toBeNull();
  });

  it('calls a connection error a state, with a way to retry', () => {
    const problem = describeSyncProblem({
      ...base,
      status: status({
        serverConnected: false,
        serverConnectionError: 'Connection refused',
      }),
    });

    expect(problem?.cause).toBe('offline');
    expect(problem?.actions).toEqual(['try-again']);
  });

  it('owns an unexplained refused sync, and has not reported it yet', () => {
    const problem = describeSyncProblem({
      ...base,
      status: status({
        lastDriveSyncError: { drive: DRIVE, message: 'boom', timestamp: 1 },
      }),
    });

    expect(problem).toMatchObject({
      cause: 'ours',
      reported: false,
      actions: ['try-again'],
    });
  });

  it('ignores a sync error that belongs to another drive', () => {
    expect(
      describeSyncProblem({
        ...base,
        status: status({
          lastDriveSyncError: {
            drive: 'did:ad:other',
            message: 'boom',
            timestamp: 1,
          },
        }),
      }),
    ).toBeNull();
  });

  it('points a full plan at storage', () => {
    const problem = describeSyncProblem({
      ...base,
      status: status({
        lastDriveSyncError: {
          drive: DRIVE,
          message: 'Drive has reached its storage quota on this node',
          timestamp: 1,
        },
      }),
    });

    expect(problem?.actions).toEqual(['storage']);
  });

  it('names missing write access without blaming us', () => {
    const problem = describeSyncProblem({
      ...base,
      status: status({ blockedCount: 1 }),
      entries: [
        {
          subject: 'a',
          blocked: true,
          lastAttemptError: '401 Unauthorized: no write right',
        },
      ],
    });

    expect(problem).toMatchObject({
      cause: 'you',
      key: 'no-access',
      actions: ['review-identity', 'try-again'],
    });
  });

  it('treats parked changes with an unknown error as ours, already reported', () => {
    const problem = describeSyncProblem({
      ...base,
      status: status({ blockedCount: 1 }),
      entries: [{ subject: 'a', blocked: true, lastAttemptError: 'weird' }],
    });

    expect(problem).toMatchObject({ cause: 'ours', reported: true });
  });

  it('notices changes that keep failing while connected', () => {
    const problem = describeSyncProblem({
      ...base,
      status: status({ pendingDirtyCount: 1 }),
      entries: [{ subject: 'a', failures: 5, lastAttemptError: 'weird' }],
    });

    expect(problem).toMatchObject({ key: 'failing', reported: true });
  });

  it('leaves a first failed attempt alone', () => {
    expect(
      describeSyncProblem({
        ...base,
        status: status({ pendingDirtyCount: 1 }),
        entries: [{ subject: 'a', failures: 1, lastAttemptError: 'x' }],
      }),
    ).toBeNull();
  });

  describe('scoped to the viewed drive', () => {
    const OTHER = 'did:ad:otherdrive';
    const entry = (message: string, subject: string) => [
      {
        subject,
        blocked: true,
        failures: 5,
        lastAttemptError: message,
      },
    ];
    const driveOf = (subject: string) =>
      subject.startsWith('other:') ? OTHER : DRIVE;
    const missing = 'Parent of atomic:ktCV (atomic:Xlqr) not found';

    it('ignores changes of another drive', () => {
      expect(
        describeSyncProblem({
          ...base,
          status: status({ blockedCount: 1 }),
          entries: entry(missing, 'other:doc'),
          driveOf,
        }),
      ).toBeNull();
    });

    it('ignores another drive that keeps failing', () => {
      expect(
        describeSyncProblem({
          ...base,
          entries: [
            { subject: 'other:doc', failures: 9, lastAttemptError: 'x' },
          ],
          driveOf,
        }),
      ).toBeNull();
    });

    it('still reports changes of the viewed drive', () => {
      const problem = describeSyncProblem({
        ...base,
        entries: [
          ...entry(missing, 'other:doc'),
          ...entry(missing, 'mine:doc'),
        ],
        driveOf,
      });

      expect(problem?.title).toBe('This server does not have this drive');
      expect(problem?.actions).toEqual(['connect-device', 'review-sync']);
      expect(problem?.detail).toBe(missing);
    });

    it('compares spellings of the same drive as equal', () => {
      const problem = describeSyncProblem({
        ...base,
        entries: entry('weird', 'mine:doc'),
        driveOf: () => DRIVE.replace('did:ad:', 'atomic:'),
      });

      expect(problem?.key).toBe('blocked');
    });

    it('scopes the same way when the viewed drive is a top-level resource', () => {
      const dm = 'did:ad:dm';
      const problem = describeSyncProblem({
        ...base,
        status: status({ drive: dm }),
        entries: [...entry('weird', 'drive:doc'), ...entry(missing, 'dm:doc')],
        driveOf: s => (s.startsWith('dm:') ? dm : DRIVE),
      });

      expect(problem?.key).toBe('not-hosted');
    });
  });

  describe('an update to a resource the server never received', () => {
    const message =
      'Resource not found. DID Resource atomic:Scnngpwt not found locally';
    const entry = {
      subject: 'atomic:Scnngpwt',
      blocked: false,
      failures: 5,
      lastAttemptError: message,
    };

    it('asks the person to connect a device or discard it', () => {
      const problem = describeSyncProblem({ ...base, entries: [entry] });

      expect(problem).toMatchObject({
        cause: 'you',
        actions: ['connect-device', 'discard'],
        subjects: ['atomic:Scnngpwt'],
      });
    });

    it('keeps blaming us for a genesis entry', () => {
      const problem = describeSyncProblem({
        ...base,
        entries: [{ ...entry, signedGenesis: {} as never }],
      });

      expect(problem?.cause).toBe('ours');
    });
  });

  describe('changes the server in use must not get', () => {
    const own = 'https://own.example';
    const entry = { subject: 'atomic:note' };
    const waiting = {
      ...base,
      entries: [entry],
      driveOf: () => DRIVE,
      heldRoute: () => ({ at: 'server', url: own }) as const,
    };

    it('names the server they wait for and offers to connect to it', () => {
      const problem = describeSyncProblem(waiting);
      expect(problem?.title).toContain('own.example');
      expect(problem?.actions).toEqual(['switch-server']);
      expect(problem?.server).toBe(own);
    });

    it('lets the person say an older change belongs to this server', () => {
      const problem = describeSyncProblem({
        ...waiting,
        heldRoute: () => ({ at: 'unknown' }),
      });
      expect(problem?.key).toBe('no-server');
      expect(problem?.actions).toEqual(['try-again']);
    });

    it('shows an old delete without a drive, whichever drive is open', () => {
      const problem = describeSyncProblem({
        ...waiting,
        driveOf: () => undefined,
        heldRoute: () => ({ at: 'unknown' }),
      });
      expect(problem?.key).toBe('no-drive');
      expect(problem?.actions).toEqual(['discard']);
      expect(problem?.subjects).toEqual([entry.subject]);
    });

    it('points to another drive whose changes wait, also from a local drive', () => {
      const elsewhere = {
        ...waiting,
        driveOf: () => 'atomic:other',
        driveTitle: () => 'Holidays',
      };
      expect(describeSyncProblem(elsewhere)?.title).toContain('Holidays');
      expect(describeChangesElsewhere(elsewhere)?.key).toBe('other-drive');
      expect(describeChangesElsewhere(waiting)).toBeNull();
    });

    it('is silent about what a local drive keeps', () => {
      expect(
        describeSyncProblem({ ...waiting, heldRoute: () => ({ at: 'local' }) }),
      ).toBeNull();
    });
  });

  it('blames the size of a file, not us, when the server says it is too large', () => {
    const problem = describeSyncProblem({
      ...base,
      entries: [
        {
          subject: 'atomic:file',
          blocked: true,
          lastAttemptError:
            'Uploading the file to the server failed (HTTP 413). It stays on this device.',
        },
      ],
    });
    expect(problem?.key).toBe('file-too-large');
    expect(problem?.cause).toBe('you');
  });
});

describe('offerDeclinedServer', () => {
  const found = 'https://found.example';

  it('offers it only where the server in use refuses the drive', () => {
    const refused = describeSyncProblem({ ...base, refusedByServer: true });
    const offered = offerDeclinedServer(refused, found);
    expect(offered?.actions[0]).toBe('switch-server');
    expect(offered?.server).toBe(found);
    expect(offerDeclinedServer(refused, undefined)).toBe(refused);
    expect(offerDeclinedServer(null, found)).toBeNull();

    const offline = describeSyncProblem({
      ...base,
      status: status({
        serverConnected: false,
        serverConnectionError: 'no answer',
      }),
    });
    expect(offerDeclinedServer(offline, found)).toBe(offline);
  });
});
