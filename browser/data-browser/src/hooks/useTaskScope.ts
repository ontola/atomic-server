import { useContext } from 'react';
import { canonicalizeScheme } from '@tomic/lib';
import { useCurrentAgent } from '@tomic/react';
import { TaskDrivesContext } from '../embed/taskDrives';
import { useSettings } from '../helpers/AppSettings';
import { useLocalStorage } from './useLocalStorage';
import type { TaskScope } from './useMyTasks';
import { onboardingKeys } from './useOnboardingProgress';
import { useUserSetting, userSettingProps } from './useUserSetting';

/** The drives My tasks looks through: one choice on this device, for the page
 * and the sidebar panel. */
export function useTaskScope() {
  const [agent] = useCurrentAgent();
  const { drive } = useSettings();
  const inApp = !!useContext(TaskDrivesContext);
  const [chosen, setScope] = useLocalStorage<TaskScope | undefined>(
    'myTasksScope',
    undefined,
  );
  const [welcomeDrive] = useUserSetting<string | undefined>(
    userSettingProps.welcomeDrive,
    onboardingKeys.welcomeDrive(agent?.subject),
    undefined,
  );
  // Include earlier accounts whose practice tasks live on a private board. The
  // list on the app's own home starts with the open drive everywhere.
  const all =
    !inApp &&
    !!welcomeDrive &&
    canonicalizeScheme(welcomeDrive) === canonicalizeScheme(drive);
  const scope: TaskScope = chosen ?? (all ? 'all' : 'drive');

  return [scope, setScope] as const;
}
