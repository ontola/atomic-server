import { constructOpenURL } from '../helpers/navigation';
import { focusItem } from '../helpers/focusedItem';
import { useNavigateWithTransition } from './useNavigateWithTransition';

/**
 * Opens an assigned item of a document: the document, scrolled to the item
 * of `task` and highlighting it.
 */
export function useOpenDocItem(): (
  document: string,
  task: string,
) => Promise<void> {
  const navigate = useNavigateWithTransition();

  return async (document, task) => {
    focusItem(task);
    await navigate(constructOpenURL(document));
  };
}
