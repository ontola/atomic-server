const DriveStorageKEY = 'drive';

export const driveStorage = {
  set(url: string) {
    localStorage.setItem(DriveStorageKEY, JSON.stringify(url));
  },
  get(): string | undefined {
    try {
      const val = localStorage.getItem(DriveStorageKEY);

      const drive = val && JSON.parse(val);

      return typeof drive === 'string' ? drive : undefined;
    } catch (e) {
      return undefined;
    }
  },
  /** Another tab (or the desktop launcher) changed or cleared the selection. */
  subscribe(select: (drive: string) => void) {
    const onStorage = (event: StorageEvent) => {
      if (event.storageArea !== localStorage) return;

      if (event.key === DriveStorageKEY || event.key === null) {
        select(driveStorage.get() ?? '');
      }
    };

    window.addEventListener('storage', onStorage);

    return () => window.removeEventListener('storage', onStorage);
  },
};
