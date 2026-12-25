// @wc-ignore-file
import { isEmbedded } from '../embedMode';
import { isRunningInTauri } from '../tauri';

export type InstallDevice = 'desktop' | 'mobile';

/** A narrow browser window on a computer is still a desktop. iPadOS can
 * identify as a Mac, but supports multiple simultaneous touch points. */
export function currentDevice(): InstallDevice {
  if (typeof navigator === 'undefined') return 'desktop';
  const { userAgent, maxTouchPoints } = navigator;

  return /Android|iPhone|iPad|iPod|Mobile/i.test(userAgent) ||
    (/Macintosh/i.test(userAgent) && maxTouchPoints > 1)
    ? 'mobile'
    : 'desktop';
}

export function runningInstalled(): boolean {
  return (
    isRunningInTauri() ||
    isEmbedded() ||
    (typeof window !== 'undefined' &&
      (window.matchMedia?.('(display-mode: standalone)').matches ||
        ('standalone' in navigator && navigator.standalone === true)))
  );
}

/** Pick once, when writing the row. Its target stays the same on other devices. */
export function installTarget(): InstallDevice {
  const device = currentDevice();
  if (!runningInstalled()) return device;
  // The Flutter app's page: the app is there already, on any device.
  if (isEmbedded()) return 'desktop';

  return device === 'mobile' ? 'desktop' : 'mobile';
}
