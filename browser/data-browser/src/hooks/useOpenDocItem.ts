import { constructOpenURL } from '../helpers/navigation';
import { focusDocItem } from '../helpers/tasks/docItemFocus';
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
    focusDocItem(task);
    await navigate(constructOpenURL(document));
  };
}
