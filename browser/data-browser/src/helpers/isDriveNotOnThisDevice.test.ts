import { describe, expect, it } from 'vitest';
import {
  AtomicError,
  ErrorType,
  NOT_AVAILABLE_LOCALLY_MESSAGE,
} from '@tomic/react';
import {
  isDidMissingLocally,
  isDriveNotOnThisDevice,
} from './isDriveNotOnThisDevice';

const DRIVE = 'atomic:us_drive';
const ITEM = 'atomic:item';
const store = (unhosted: string[] = []) => ({
  isUnhostedDrive: (subject: string) => unhosted.includes(subject),
  normalizeSubject: (subject: string) => subject.replace(/^did:ad:/, 'atomic:'),
});
// What a node answers for a DID it holds no copy of, as the desktop app showed
// it after signing in on a new Mac.
const didMissing = (subject: string) =>
  new AtomicError(
    `Resource not found. DID Resource ${subject} not found locally`,
    ErrorType.NotFound,
  );

describe('isDriveNotOnThisDevice', () => {
  it('recognises the "DID Resource … not found locally" answer', () => {
    expect(isDidMissingLocally(didMissing(DRIVE))).toBe(true);
    expect(isDidMissingLocally(new Error('Resource not found'))).toBe(false);
    expect(isDidMissingLocally(undefined)).toBe(false);
  });

  it('routes the open drive missing locally to the restore screen', () => {
    expect(
      isDriveNotOnThisDevice(DRIVE, didMissing(DRIVE), store(), DRIVE),
    ).toBe(true);
    // Either scheme spelling of the open drive.
    expect(
      isDriveNotOnThisDevice(
        'did:ad:us_drive',
        didMissing('did:ad:us_drive'),
        store(),
        DRIVE,
      ),
    ).toBe(true);
  });

  it('routes an unhosted drive missing locally to the restore screen', () => {
    expect(
      isDriveNotOnThisDevice(DRIVE, didMissing(DRIVE), store([DRIVE]), ITEM),
    ).toBe(true);
  });

  it('leaves a missing item in a drive to the plain error page', () => {
    // More likely deleted than "not on this device"; that page still offers
    // the vault restore.
    expect(isDriveNotOnThisDevice(ITEM, didMissing(ITEM), store(), DRIVE)).toBe(
      false,
    );
  });

  it('keeps routing the generic not-available message for any subject', () => {
    expect(
      isDriveNotOnThisDevice(
        ITEM,
        new AtomicError(NOT_AVAILABLE_LOCALLY_MESSAGE, ErrorType.Transport),
        store(),
        DRIVE,
      ),
    ).toBe(true);
  });

  it('leaves other errors alone', () => {
    expect(
      isDriveNotOnThisDevice(
        DRIVE,
        new AtomicError('Unauthorized', ErrorType.Unauthorized),
        store(),
        DRIVE,
      ),
    ).toBe(false);
    expect(isDriveNotOnThisDevice(DRIVE, undefined, store(), DRIVE)).toBe(
      false,
    );
  });
});
