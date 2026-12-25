import { describe, expect, it } from 'vitest';
import { driveHostingState } from './driveHostingState';

describe('drive hosting states', () => {
  it('only labels explicit device-only storage Local', () => {
    expect(driveHostingState(true)).toMatchObject({
      kind: 'local',
      labels: ['On this device'],
    });
    expect(driveHostingState(false)).toMatchObject({
      kind: 'remote',
      labels: ['Server not found yet'],
    });
  });
  it('names the server that hosts a drive instead of Remote', () => {
    const state = driveHostingState(
      false,
      undefined,
      undefined,
      'atomicdata.dev',
    );

    expect(state).toMatchObject({
      kind: 'remote',
      labels: ['atomicdata.dev'],
      hints: ['atomicdata.dev hosts this drive, and this app connects to it.'],
    });
    expect(
      driveHostingState(
        false,
        undefined,
        { status: 'active', last_backup_at: 1 },
        'localhost:9883',
      ).labels,
    ).toEqual(['localhost:9883', 'Vault']);
    expect(
      driveHostingState(true, undefined, undefined, 'atomicdata.dev').labels,
    ).toEqual(['On this device']);
    expect(
      driveHostingState(
        false,
        { status: 'Active', resource_count: 5 },
        undefined,
        'atomicdata.dev',
      ).labels,
    ).toEqual(['Cloud server']);
  });
  it.each(['Pending', 'Active'])(
    'does not claim an empty %s placement is hosted',
    status => {
      expect(
        driveHostingState(false, { status, resource_count: 0 }).labels,
      ).toEqual(['Cloud server setup']);
    },
  );
  it('shows the backup independently of the hosted copy', () => {
    expect(
      driveHostingState(
        false,
        { status: 'Active', resource_count: 5 },
        { status: 'active', last_backup_at: 123 },
      ),
    ).toMatchObject({ kind: 'server', labels: ['Cloud server', 'Vault'] });
  });
  it('does not infer an encrypted backup from hosting', () => {
    const server = { status: 'Active', resource_count: 7 };
    expect(driveHostingState(false, server).hints.join(' ')).not.toContain(
      'backup',
    );
    expect(
      driveHostingState(false, server, {
        status: 'active',
        last_backup_at: null,
      }).labels,
    ).toEqual(['Cloud server', 'Vault setup']);
    expect(
      driveHostingState(false, server, {
        status: 'suspended',
        last_backup_at: 4,
      }).labels,
    ).toEqual(['Cloud server', 'Vault paused']);
  });
  it('shows the vault next to a drive without a server', () => {
    expect(
      driveHostingState(true, undefined, {
        status: 'active',
        last_backup_at: null,
      }).labels,
    ).toEqual(['On this device', 'Vault setup']);
    expect(
      driveHostingState(false, undefined, {
        status: 'active',
        last_backup_at: 1,
      }).labels,
    ).toEqual(['Server not found yet', 'Vault']);
    expect(
      driveHostingState(true, undefined, {
        status: 'suspended',
        last_backup_at: 1,
      }).labels,
    ).toEqual(['On this device', 'Vault paused']);
  });
  it.each([
    ['Suspended', 'Cloud server paused'],
    ['Error', 'Cloud server error'],
    ['unrecognized', 'Cloud server unknown'],
  ])('preserves %s instead of showing a healthy server', (status, label) => {
    expect(
      driveHostingState(false, { status, resource_count: 5 }),
    ).toMatchObject({
      kind: 'problem',
      labels: [label],
    });
  });
  it('does not show disabled services as enabled', () => {
    expect(
      driveHostingState(
        true,
        { status: 'Disabled' },
        { status: 'disabled', last_backup_at: 123 },
      ),
    ).toMatchObject({ kind: 'local', labels: ['On this device'] });
  });
  it('explains every label in its tooltip hint', () => {
    const states = [
      driveHostingState(true),
      driveHostingState(false, undefined, {
        status: 'active',
        last_backup_at: 1,
      }),
      driveHostingState(true, undefined, {
        status: 'suspended',
        last_backup_at: 1,
      }),
      ...['Active', 'Pending', 'Suspended', 'Error', 'odd'].map(status =>
        driveHostingState(false, { status, resource_count: 5 }),
      ),
    ];

    for (const { labels, hints } of states) {
      expect(hints).toHaveLength(labels.length);
      hints.forEach(hint => expect(hint).toMatch(/^\S.*\.$/));
    }

    expect(
      driveHostingState(false, { status: 'Active', resource_count: 5 }).hints,
    ).toEqual([expect.stringContaining('readable copy')]);
    expect(driveHostingState(true).hints).toEqual([
      expect.stringContaining('stays on your devices'),
    ]);
  });
});
