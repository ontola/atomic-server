import {
  core,
  useArray,
  useCanWrite,
  useCurrentAgent,
  useResource,
  useString,
} from '@tomic/react';
import { useSettings } from '@helpers/AppSettings';
import { useIsPrivateDrive } from '@hooks/useIsPrivateDrive';
import {
  useOnboardingProgress,
  type OnboardingStep,
} from '@hooks/useOnboardingProgress';
import { onboardingStepTitle } from './onboardingStepTitle';
import { Panel, usePanelList } from './usePanelList';

/**
 * Whether the current drive has onboarding steps at all: it is your own, not
 * the private one, and you did not hide them. One answer for the sidebar, the
 * drive page and My tasks.
 */
export function useShowGettingStarted(): boolean {
  const { drive } = useSettings();
  const resource = useResource(drive);
  const canEdit = useCanWrite(resource);
  const [agent] = useCurrentAgent();
  const isPrivate = useIsPrivateDrive(resource.subject);
  // Whoever made the drive is its first writer; people invited later come after.
  const [writers] = useArray(resource, core.properties.write);
  const { enabledPanels } = usePanelList();

  return (
    enabledPanels.has(Panel.GettingStarted) &&
    canEdit &&
    !isPrivate &&
    !!agent &&
    writers?.[0] === agent.subject
  );
}

export type OnboardingProgress = ReturnType<typeof useOnboardingProgress>;

/**
 * Both rounds as My tasks lists them, next to the real tasks. They stay derived
 * from progress: no task resources are made, so a step has no date and cannot
 * be checked or reopened by hand.
 */
export function useOnboardingTasks(
  enabled: boolean,
  query: string,
): { progress: OnboardingProgress; steps: OnboardingStep[] } {
  const show = useShowGettingStarted() && enabled;
  const { drive } = useSettings();
  const [name] = useString(useResource(drive), core.properties.name);
  const progress = useOnboardingProgress(drive, name, { withAdvanced: show });
  const words = query.toLowerCase().split(/\s+/);

  return {
    progress,
    steps:
      show && !progress.loading
        ? [...progress.steps, ...progress.advancedSteps].filter(step => {
            const title = onboardingStepTitle(step).toLowerCase();

            return words.every(word => title.includes(word));
          })
        : [],
  };
}
