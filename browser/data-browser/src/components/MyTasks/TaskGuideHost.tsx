import { useEffect } from 'react';
import { useAISettings } from '../AI/AISettingsContext';
import { useAISidebar } from '../AI/AISidebarContext';
import { useNewResourceUI } from '../forms/NewForm/useNewResourceUI';
import { provideTaskGuideActions } from '../../helpers/tasks/onboardingGuide';
import { useIsLinkedToAccount } from '../../hooks/useIsLinkedToAccount';

/** Lets a practice task open what it is about. Its click handler lives above
 * the dialog and panel contexts it needs. */
export function TaskGuideHost(): null {
  const linked = useIsLinkedToAccount();
  const { needsAccountForAI } = useAISettings();
  const { setIsOpen, openChat } = useAISidebar();
  const createResource = useNewResourceUI();

  useEffect(
    () =>
      provideTaskGuideActions({
        linked,
        needsAccountForAI,
        create: (classSubject, parent) =>
          void createResource(classSubject, parent),
        openAI: newChat => (newChat ? openChat() : setIsOpen(true)),
      }),
    [linked, needsAccountForAI, createResource, setIsOpen, openChat],
  );

  return null;
}
