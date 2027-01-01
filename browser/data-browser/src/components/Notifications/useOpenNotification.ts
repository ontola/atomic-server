import { useRouter } from '@tanstack/react-router';
import { useStore } from '@tomic/react';
import { parseEntryId } from '@tomic/resource-ui/helpers/chatLog';
import toast from 'react-hot-toast';
import { focusItem } from '../../helpers/focusedItem';
import { constructOpenURL } from '../../helpers/navigation';
import { prepareNotificationTarget } from '../../helpers/notifications/notificationTarget';
import { useNavigateWithTransition } from '../../hooks/useNavigateWithTransition';
import { useRightPanel } from '../RightPanel/RightPanelContext';

const missingItemToast = 'notification-item-missing';

export function useOpenNotification() {
  const store = useStore();
  const navigate = useNavigateWithTransition();
  const router = useRouter();
  const { setPanelOpen } = useRightPanel();

  /** `comment`: the entry (`<page>#<key>`) to scroll to in the comments. */
  return async (
    target: string,
    {
      comments,
      comment,
      onOpen,
    }: {
      comments: boolean | (() => Promise<boolean>);
      comment?: string;
      onOpen: () => void;
    },
  ) => {
    const from = router.state.location.href;
    const result = await prepareNotificationTarget(
      store,
      target,
      comment && parseEntryId(comment)?.page,
    );
    if (result === 'cancelled' || router.state.location.href !== from) return;

    if (result === 'missing') {
      toast.error(
        'This item was not found in the current drive. Open its drive and try again.',
        { id: missingItemToast },
      );

      return;
    }

    toast.dismiss(missingItemToast);
    onOpen();
    const url = constructOpenURL(target);
    // A contextual panel opened before navigation closes on subjectless
    // routes like Settings and Notifications. Never open it on a later page.
    const [, showComments] = await Promise.all([
      navigate(url),
      typeof comments === 'function' ? comments() : comments,
    ]);
    const { pathname, searchStr, search } = router.state.location;

    if (
      showComments &&
      (search.subject === target || pathname + searchStr === url)
    ) {
      focusItem(comment);
      setPanelOpen('comments', true);
    }
  };
}
