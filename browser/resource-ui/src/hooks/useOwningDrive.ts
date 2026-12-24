import { useEffect, useState } from 'react';
import { useDrive, useStore } from '@tomic/react';
import { findOwningDrive, settledOwningDrive } from '../helpers/owningDrive.js';

interface Owner {
  subject: string;
  /** Null: looked for, not found. */
  drive: string | null;
}

/**
 * The drive `subject` belongs to, which need not be the open one: a link can
 * lead into another drive. Undefined while that is being looked up, null when
 * it cannot be found.
 *
 * Answers once per subject and then stays put, so what was started with the
 * drive (an app's frame) is not restarted when an ancestor changes or arrives
 * late.
 */
export function useOwningDrive(
  subject: string | undefined,
): string | null | undefined {
  const store = useStore();
  const [found, setFound] = useState<Owner | undefined>(() => {
    const drive =
      subject &&
      settledOwningDrive(
        store,
        store.resources.get(store.normalizeSubject(subject)),
      );

    return drive ? { subject, drive } : undefined;
  });
  const known = found?.subject === subject ? found : undefined;

  useEffect(() => {
    if (!subject) {
      setFound(undefined);

      return;
    }

    if (known) return;
    let live = true;

    void findOwningDrive(store, subject).then(drive => {
      if (live) setFound({ subject, drive: drive ?? null });
    });

    return () => {
      live = false;
    };
  }, [store, subject, known]);

  return known?.drive;
}

/**
 * {@link useOwningDrive}, or the open drive when the owner cannot be found.
 * Undefined while it is being looked up: wait, do not guess.
 */
export function useOwningOrOpenDrive(
  subject: string | undefined,
): string | undefined {
  const owner = useOwningDrive(subject);
  const [open] = useDrive();

  return owner === null ? open : owner;
}
