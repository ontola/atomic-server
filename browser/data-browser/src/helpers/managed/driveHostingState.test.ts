import { describe, expect, it } from 'vitest';
import { driveHostingState } from './driveHostingState';

describe('drive hosting states', () => {
  it('only labels explicit device-only storage Local', () => {
    expect(driveHostingState(true)).toEqual({
      kind: 'local',
      labels: ['Local'],
    });
    expect(driveHostingState(false)).toEqual({
      kind: 'remote',
      labels: ['Remote'],
    });
  });
  it.each(['Pending', 'Active'])(
    'does not claim an empty %s placement is hosted',
    status => {
      expect(
        driveHostingState(false, { status, resource_count: 0 }).labels,
      ).toEqual(['Cloud server setup']);
    },
  );
  it('shows just Cloud server for a hosted drive, without its vault', () => {
    expect(
      driveHostingState(
        false,
        { status: 'Active', resource_count: 5 },
        { status: 'active', last_backup_at: 123 },
      ),
    ).toEqual({ kind: 'server', labels: ['Cloud server'] });
  });
  it('shows the vault next to a drive without a server', () => {
    expect(
      driveHostingState(true, undefined, {
        status: 'active',
        last_backup_at: null,
      }).labels,
    ).toEqual(['Local', 'Vault setup']);
    expect(
      driveHostingState(false, undefined, {
        status: 'active',
        last_backup_at: 1,
      }).labels,
    ).toEqual(['Remote', 'Vault']);
    expect(
      driveHostingState(true, undefined, {
        status: 'suspended',
        last_backup_at: 1,
      }).labels,
    ).toEqual(['Local', 'Vault paused']);
  });
  it.each([
    ['Suspended', 'Cloud server paused'],
    ['Error', 'Cloud server error'],
    ['unrecognized', 'Cloud server unknown'],
  ])('preserves %s instead of showing a healthy server', (status, label) => {
    expect(driveHostingState(false, { status, resource_count: 5 })).toEqual({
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
    ).toEqual({ kind: 'local', labels: ['Local'] });
  });
});
