import type { OnboardingStep } from '@hooks/useOnboardingProgress';
import { getAccountServiceUrl } from '@helpers/managed/cloudSync';

/** What a step is called, in its row and in the My tasks search. */
export function onboardingStepTitle({ id, needs }: OnboardingStep): string {
  switch (id) {
    case 'name':
      return 'Name your drive';
    case 'create':
      return 'Make something';
    case 'ai':
      return 'Talk to the AI';
    case 'invite':
      return 'Invite someone';
    case 'save':
      if (needs === 'backup') return 'Back up this drive';

      return getAccountServiceUrl()
        ? 'Register with email'
        : 'Connect a device';
    case 'table':
      return 'Make a table';
    case 'form':
      return 'Make a form';
    case 'app':
      return 'Build an app with AI';
    case 'message':
      return 'Send someone a message';
    case 'desktop':
      return 'Get the desktop app';
  }
}
