import { useEffect, useEffectEvent } from 'react';
import { useRightPanel } from '../components/RightPanel/RightPanelContext';
import { focusItem } from '../helpers/focusedItem';

/**
 * Shows the comment (`<page>#<key>`) a page was opened for in its Comments
 * panel, as a tap on a notification does in the web app, then calls `done`.
 * `ready`: the drive of the page is adopted. A change of drive closes the
 * panels, so opening it earlier would be undone.
 */
export function useShowComment(
  comment: string | undefined,
  ready: boolean,
  done: () => void,
): void {
  const { activePanel, setPanelOpen } = useRightPanel();

  const shown = useEffectEvent(done);

  useEffect(() => {
    if (!comment || !ready) return;

    if (activePanel !== 'comments') {
      setPanelOpen('comments', true);

      return;
    }

    focusItem(comment);
    shown();
  }, [comment, ready, activePanel, setPanelOpen]);
}
