import type { Resource } from '@tomic/react';
import { usePluginClass } from './useDriveClass';

/**
 * Whether this resource is a plugin.
 *
 * A plugin's class is created per drive, so it has no fixed subject and cannot
 * appear in `ResourcePage`'s static switch. The check has to be a hook.
 */
export function useIsPlugin(
  resource: Resource,
  drive: string | undefined,
): boolean {
  const pluginClass = usePluginClass(drive);

  return pluginClass !== undefined && resource.hasClasses(pluginClass);
}
