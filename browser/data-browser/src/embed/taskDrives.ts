// @wc-ignore-file
import { createContext } from 'react';
import type { NativeChannel } from '@tomic/lib';
import { paths } from '../routes/paths';

/** Flutter knows which drives are on the device. Its first entry is the
 * drive selected on Home, which is also the destination for new tasks. */
export const TaskDrivesContext = createContext<string[] | undefined>(undefined);

export async function readTaskDrives(
  channel: NativeChannel,
  path: string | null,
) {
  if (path?.split('?')[0] !== paths.myTasks) return;

  const drives = await channel.call('taskDrives', []).catch(() => []);

  if (Array.isArray(drives)) {
    return drives.filter(
      (drive): drive is string => typeof drive === 'string' && !!drive,
    );
  }

  return [];
}
