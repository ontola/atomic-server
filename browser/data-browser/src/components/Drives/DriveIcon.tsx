import type { Resource } from '@tomic/lib';
import { ResourceGlyph } from '@tomic/resource-ui/components/ResourceGlyph';
import { FaHardDrive, FaHouse } from 'react-icons/fa6';

/** The header, picker and drive settings use the same picture and fallback.
 * A catalog emoji can stand in for a drive we haven't loaded on this device. */
export function DriveIcon({
  resource,
  isPrivate,
  catalogEmoji,
}: {
  resource?: Resource;
  isPrivate: boolean;
  catalogEmoji?: string;
}) {
  const Fallback = isPrivate ? FaHouse : FaHardDrive;

  if (resource && !resource.error && (!resource.loading || !catalogEmoji)) {
    return <ResourceGlyph resource={resource} fallbackIcon={Fallback} />;
  }

  return catalogEmoji || <Fallback />;
}
