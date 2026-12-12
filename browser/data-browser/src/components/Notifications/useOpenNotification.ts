import { useRouter } from '@tanstack/react-router';
import { constructOpenURL } from '../../helpers/navigation';
import { useNavigateWithTransition } from '../../hooks/useNavigateWithTransition';
import { useRightPanel } from '../RightPanel/RightPanelContext';

export function useOpenNotification() {
  const navigate = useNavigateWithTransition();
  const router = useRouter();
  const { setPanelOpen } = useRightPanel();

  return async (target: string, comments: boolean | Promise<boolean>) => {
    const url = constructOpenURL(target);
    // A contextual panel opened before navigation closes on subjectless
    // routes like Settings and Notifications. Never open it on a later page.
    const [, showComments] = await Promise.all([navigate(url), comments]);
    const { pathname, searchStr, search } = router.state.location;

    if (
      showComments &&
      (search.subject === target || pathname + searchStr === url)
    ) {
      setPanelOpen('comments', true);
    }
  };
}
