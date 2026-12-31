import {
  BubbleMenu,
  type BubbleMenuProps,
} from '@tomic/resource-ui/chunks/RTE/BubbleMenu';
import { useTipTapEditor } from '@tomic/resource-ui/chunks/RTE/TiptapContext';

export const FullBubbleMenu: React.FC<BubbleMenuProps> = props => {
  const editor = useTipTapEditor();

  // A destroyed editor keeps its `view` — TipTap flips `isDestroyed` instead
  // — so `!editor.view` alone let the menu keep rendering against a dead
  // editor.
  if (!editor.view || editor.isDestroyed) {
    return null;
  }

  return <BubbleMenu {...props} />;
};
