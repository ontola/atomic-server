import { useStore } from '@tomic/react';
import { parseEntryId } from '@tomic/resource-ui/helpers/chatLog';
import { useRightPanel } from '../components/RightPanel/RightPanelContext';
import { focusComment } from '../helpers/commentFocus';
import { constructOpenURL } from '../helpers/navigation';
import { commentTarget } from '../helpers/tasks/commentTask';
import { useNavigateWithTransition } from './useNavigateWithTransition';

/**
 * Opens a comment: the item it is on with the Comments panel open (or the
 * chat it was said in), scrolled to the message.
 */
export function useOpenComment(): (
  id: string,
  options?: {
    /** A link already went to the item: only open the panel there. */
    navigated?: boolean;
  },
) => Promise<void> {
  const store = useStore();
  const navigate = useNavigateWithTransition();
  const { setPanelOpen } = useRightPanel();

  return async (id, { navigated = false } = {}) => {
    const parsed = parseEntryId(id);

    if (!parsed) return;

    const target = commentTarget(await store.getResource(parsed.page));

    if (!target) return;

    focusComment(id);
    if (!navigated) await navigate(constructOpenURL(target.subject));

    if (target.comments) setPanelOpen('comments', true);
  };
}
