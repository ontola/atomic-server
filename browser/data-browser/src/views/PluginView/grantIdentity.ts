const PREFIX = 'atomic.plugins.ui.v2.';

/** Browser consent is local to one actor and installation, not a plugin name. */
export function grantIdentity(
  server: string,
  drive: string,
  actor: string,
  installation: string,
): string {
  return `${PREFIX}${JSON.stringify([server, drive, actor, installation])}`;
}

/** Whether `actor` let `installation` read or contact something, on this device. */
export function hasReadGrants(actor: string, installation: string): boolean {
  return Object.keys(localStorage).some(key => {
    if (!key.startsWith(PREFIX)) return false;

    try {
      const [, , who, what] = JSON.parse(key.slice(PREFIX.length)) as string[];
      if (who !== actor || what !== installation) return false;
      const { read, contact } = JSON.parse(localStorage.getItem(key) ?? '{}');

      return (
        read?.allowAll === true ||
        read?.allowed?.length > 0 ||
        contact?.allowed?.length > 0
      );
    } catch {
      return false;
    }
  });
}
