import { useCurrentAgent, useStore } from '@tomic/react';
import { useSettings } from '@helpers/AppSettings';
import { grantIdentity } from './grantIdentity';
import { useLocalStorage } from '@tomic/resource-ui/hooks/useLocalStorage';

export interface PermissionScope {
  allowAll: boolean;
  allowed: string[];
}

export interface PluginPermissions {
  read: PermissionScope;
  write: PermissionScope;
  /** Servers it may make Atomic contact, as origins. Older answers lack it. */
  contact?: PermissionScope;
}

const NOTHING: PermissionScope = { allowAll: false, allowed: [] };

const defaultValue: PluginPermissions = { read: NOTHING, write: NOTHING };

/** `inDrive` is the drive the plugin belongs to, if that is not the open one. */
export function useStoredPluginGrants(
  plugin: string,
  type: keyof PluginPermissions,
  inDrive?: string,
) {
  const store = useStore();
  const [agent] = useCurrentAgent();
  const { drive } = useSettings();
  const [stored, setGrantsStorage] = useLocalStorage<PluginPermissions>(
    grantIdentity(
      store.getServerUrl(),
      inDrive ?? drive,
      agent?.subject ?? '',
      plugin,
    ),
    defaultValue,
  );

  const grants = stored[type] ?? NOTHING;

  const setGrants = (value: PermissionScope) => {
    // Another kind can have been answered since this render.
    setGrantsStorage(all => ({ ...all, [type]: value }));
  };

  const addGrant = (subject: string) => {
    if (grants.allowAll) return;

    if (grants.allowed.includes(subject)) return;

    setGrants({ ...grants, allowed: [...grants.allowed, subject] });
  };

  return {
    grants,
    setGrants,
    addGrant,
  };
}
