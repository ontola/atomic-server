import { canonicalizeScheme, core, type Resource } from '@tomic/lib';

/**
 * Whether `agent` made this drive, and so may delete it for everybody. An old
 * drive names no creator: then it is the first agent in `write`, as for the
 * drives Cloud Vault backs up (`ownDrives`).
 */
export function ownsDrive(
  resource: Resource | undefined,
  agent: string | undefined,
): boolean {
  if (!resource || !agent) return false;

  const writers = resource.get(core.properties.write);
  const owner =
    resource.getCreatedBy() ??
    (Array.isArray(writers) ? writers[0] : undefined);

  return (
    typeof owner === 'string' &&
    canonicalizeScheme(owner) === canonicalizeScheme(agent)
  );
}
