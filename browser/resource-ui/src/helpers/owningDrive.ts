import { core, server, type Resource, type Store } from '@tomic/react';

/** Server-managed property that names the drive a resource was last saved in. */
export const DRIVE_PROP = 'https://atomicdata.dev/properties/drive';

/** Same limit as the server (`MAX_PARENT_DEPTH` in `hierarchy.rs`). */
const MAX_PARENTS = 64;

/** How long to wait for ancestors before settling for what is known. */
const WAIT_MS = 10_000;

/**
 * The drive a resource names itself. That stamp comes with the resource, so
 * this works for someone who can read the resource but not its drive or other
 * ancestors.
 *
 * A resource with no stamp is itself a drive root ("top-level resources ARE
 * their own drive", see `commit.rs`): a Drive is its own drive. Anything else
 * is unknown; never guess a non-drive resource to be its own drive.
 */
export function stampedDrive(
  resource: Resource,
  subject = resource.subject,
): string | undefined {
  const stamp = resource.get(DRIVE_PROP) as unknown;

  if (typeof stamp === 'string' && stamp.length > 0) {
    return stamp;
  }

  return resource.getClasses().includes(server.classes.drive)
    ? subject
    : undefined;
}

type WalkStore = Pick<Store, 'getDrive' | 'normalizeSubject' | 'resources'>;

/**
 * The owning drive as far as the loaded ancestors tell. The parents decide, as
 * on the server (`current_drive` in `hierarchy.rs`): a stamp stays behind when
 * a folder moves to another drive, so it only counts where the walk ends early.
 * `missing` is the ancestor that has to be read to know better.
 */
function walkParents(
  store: WalkStore,
  resource: Resource,
): { drive: string | undefined; missing?: string } {
  const key = (subject: string) => store.normalizeSubject(subject);
  const isSame = (a: string, b: string | undefined) => !!b && key(a) === key(b);
  const open = store.getDrive();
  const own = stampedDrive(resource);
  // `did:ad:x` and `atomic:x` are one drive, but a server files some things
  // under the text. So keep the text that is already in use.
  const spelled = (drive: string | undefined) =>
    drive && ([open, own].find(known => isSame(drive, known)) ?? drive);

  const seen = new Set<string>();
  let current = resource;
  let stamp = own;

  while (seen.size < MAX_PARENTS && !seen.has(key(current.subject))) {
    const { subject } = current;
    seen.add(key(subject));

    const stamped = stampedDrive(current);
    const parent = current.get(core.properties.parent) as unknown;

    if (isSame(subject, stamped) || isSame(subject, open)) {
      return { drive: spelled(subject) };
    }

    if (typeof parent !== 'string' || !parent) {
      return {
        drive: spelled(stamped ?? (seen.size > 1 ? subject : undefined)),
      };
    }

    stamp = stamped ?? stamp;

    // Known without reading it, which someone may not even be allowed to.
    if (isSame(parent, open)) return { drive: open };

    const next = store.resources.get(key(parent));

    if (next?.error) break;
    if (!next || next.loading)
      return { drive: spelled(stamp), missing: parent };

    current = next;
  }

  return { drive: spelled(stamp) };
}

/**
 * The drive `resource` belongs to, from what is loaded now. For a query that
 * has to be scoped during render; undefined when it isn't known (yet), and
 * callers then fall back to the open drive.
 */
export function loadedOwningDrive(
  store: WalkStore,
  resource: Resource,
): string | undefined {
  return walkParents(store, resource).drive;
}

/** Like {@link loadedOwningDrive}, or undefined while an ancestor is unread. */
export function settledOwningDrive(
  store: WalkStore,
  resource: Resource | undefined,
): string | undefined {
  if (!resource || resource.loading || resource.error) return undefined;
  const { drive, missing } = walkParents(store, resource);

  return missing ? undefined : drive;
}

/**
 * The drive `subject` belongs to, reading the ancestors that are not loaded
 * yet. Undefined when nothing says which drive it is.
 */
export async function findOwningDrive(
  store: WalkStore & Pick<Store, 'getResource'>,
  subject: string,
): Promise<string | undefined> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const tooLong = new Promise<undefined>(resolve => {
    timer = setTimeout(() => resolve(undefined), WAIT_MS);
  });
  const read = (wanted: string) =>
    Promise.race([store.getResource(wanted).catch(() => undefined), tooLong]);

  try {
    const resource = await read(subject);
    if (!resource) return undefined;

    const asked = new Set<string>();

    for (;;) {
      const { drive, missing } = walkParents(store, resource);
      if (!missing || asked.has(missing)) return drive;

      asked.add(missing);
      if (!(await read(missing))) return walkParents(store, resource).drive;
    }
  } finally {
    clearTimeout(timer);
  }
}
