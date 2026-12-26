import { useEffect, useRef, useState, type ReactNode } from 'react';
import { useRequestPermissionDialog } from '@views/PluginView/useRequestPermissionDialog';
import { readConsent, type ReadConsent } from './appReads';

/**
 * What the person lets this open app read outside its own data. Asked in the
 * dialog that packaged views use, and kept on this device where theirs is.
 */
export function useAppReadConsent(
  app: string,
  drive: string,
  appTitle: string,
): {
  /** Stable for as long as the app is open. */
  consent: ReadConsent;
  /** For what the person picked for the app. */
  allow: (subject: string) => void;
  dialog: ReactNode;
} {
  const permission = useRequestPermissionDialog(appTitle, 'read', app, drive);
  const latest = useRef(permission);
  useEffect(() => {
    latest.current = permission;
  });

  const [consent] = useState(() =>
    readConsent(
      () => latest.current.granted(),
      root => latest.current.request(root),
    ),
  );

  return { consent, allow: permission.grant, dialog: permission.dialog };
}
