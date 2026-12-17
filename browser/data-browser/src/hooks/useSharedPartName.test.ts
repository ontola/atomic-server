import { describe, expect, it, vi } from 'vitest';
import type { Resource } from '@tomic/react';
import { sharedPartName } from './useSharedPartName';

vi.mock('@tomic/react', () => ({
  core: { properties: { name: 'name' } },
  server: { classes: { drive: 'Drive' } },
  useResources: vi.fn(),
}));
vi.mock('./usePrivateDriveList', () => ({ usePrivateDriveList: vi.fn() }));

const DRIVE_PROP = 'https://atomicdata.dev/properties/drive';

function resource(
  subject: string,
  props: Record<string, unknown>,
  error?: Error,
): Resource {
  return {
    subject,
    error,
    get: (p: string) => props[p],
    getClasses: () => [],
  } as unknown as Resource;
}

describe('the name of a drive whose root is not readable', () => {
  const intern = resource('did:ad:intern', {
    name: 'Intern',
    [DRIVE_PROP]: 'did:ad:drive',
  });
  const elsewhere = resource('did:ad:other', {
    name: 'Elsewhere',
    [DRIVE_PROP]: 'did:ad:other-drive',
  });

  it('is the name of the folder shared from it', () => {
    expect(sharedPartName([elsewhere, intern], 'did:ad:drive')).toBe('Intern');
  });

  it('matches either spelling of the drive', () => {
    expect(sharedPartName([intern], 'atomic:drive')).toBe('Intern');
  });

  it('is unknown when nothing from that drive is shared', () => {
    expect(sharedPartName([elsewhere], 'did:ad:drive')).toBe(undefined);
  });

  it('skips shared resources that cannot be read', () => {
    const gone = resource(
      'did:ad:gone',
      { name: 'Gone', [DRIVE_PROP]: 'did:ad:drive' },
      new Error('Unauthorized'),
    );
    expect(sharedPartName([gone], 'did:ad:drive')).toBe(undefined);
  });
});
