import { useEffect } from 'react';

// Screen locks are optional and automatically released when the tab hides.
export function useMeetingWakeLock(listening: boolean) {
  useEffect(() => {
    if (!listening || !navigator.wakeLock) return;
    let closed = false;
    let pending = false;
    let lock: WakeLockSentinel | undefined;

    function request() {
      if (document.hidden || pending || (lock && !lock.released)) return;
      pending = true;
      navigator.wakeLock.request('screen').then(
        acquired => {
          pending = false;
          if (closed) void acquired.release();
          else lock = acquired;
        },
        () => {
          // A low battery or a browser setting can prevent a screen lock.
          pending = false;
        },
      );
    }

    request();
    document.addEventListener('visibilitychange', request);

    return () => {
      closed = true;
      document.removeEventListener('visibilitychange', request);
      void lock?.release();
    };
  }, [listening]);
}
