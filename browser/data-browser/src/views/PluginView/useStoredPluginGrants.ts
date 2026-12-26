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
}

const defaultValue = {
  read: {
    allowAll: false,
    allowed: [],
  },
  write: {
    allowAll: false,
    allowed: [],
  },
};

/** `inDrive` is the drive the plugin belongs to, if that is not the open one. */
export function useStoredPluginGrants(
  plugin: string,
  type: 'read' | 'write',
  inDrive?: string,
) {
  const store = useStore();
  const [agent] = useCurrentAgent();
  const { drive } = useSettings();
  const [grants, setGrantsStorage] = useLocalStorage<PluginPermissions>(
    grantIdentity(
      store.getServerUrl(),
      inDrive ?? drive,
      agent?.subject ?? '',
      plugin,
    ),
    defaultValue,
  );

  const setGrants = (value: PermissionScope) => {
    setGrantsStorage({
      ...grants,
      [type]: value,
    });
  };

  const addGrant = (subject: string) => {
    if (grants[type].allowAll) return;

    if (grants[type].allowed.includes(subject)) return;

    setGrants({
      ...grants[type],
      allowed: [...grants[type].allowed, subject],
    });
  };

  return {
    grants: grants[type],
    setGrants,
    addGrant,
  };
}
