import { resourceTheme } from '../../theme.js';
import {
  BubbleMenu as TipTapBubbleMenu,
  type BubbleMenuProps as TipTapBubbleMenuProps,
} from '@tiptap/react/menus';
import { styled } from 'styled-components';
import { Column, Row } from '@tomic/ui/components/Row';

import { PopoverContainer } from '@tomic/ui/components/Popover';
import { useState } from 'react';
import { transparentize } from 'polished';
import { useTipTapEditor } from './TiptapContext.js';
import { NodeSelectMenu } from './NodeSelectMenu.js';
import { isTextSelection, useEditorState } from '@tiptap/react';
import { MarkToggleButtons } from './MarkToggleButtons.js';
import { LinkPopoverButton } from './LinkPopoverButton.js';

export interface BubbleMenuProps {
  children?: React.ReactNode;
  extraItems?: React.ReactNode;
  onShow?: () => void;
  /** Keeps it away, while another menu is open. */
  hidden?: boolean;
  /** Controls the link form from outside. */
  linkMenuOpen?: boolean;
  onLinkMenuOpenChange?: (open: boolean) => void;
}

type ShouldShow = NonNullable<TipTapBubbleMenuProps['shouldShow']>;

/** For transactions that show or move the menu (`BUBBLE_MENU_KEY`, 'show'). */
export const BUBBLE_MENU_KEY = 'bubbleMenu';

// Focusing the link form blurs the editor, which would hide the menu the
// popover is anchored to and send it flying to the corner. Keep the menu
// shown while the form is open; the popover also portals into the menu so
// the plugin's blur guard sees focus staying inside it.
const always: ShouldShow = () => true;
const never: ShouldShow = () => false;

// TipTap's default. Spelled out because passing `null` after one of the above
// does not bring the default back.
const onSelection: ShouldShow = ({ editor, element, view, state, from, to }) =>
  editor.isEditable &&
  (view.hasFocus() || element.contains(document.activeElement)) &&
  !state.selection.empty &&
  !(
    isTextSelection(state.selection) && !state.doc.textBetween(from, to).length
  );

export function BubbleMenu({
  children,
  extraItems,
  onShow,
  hidden = false,
  linkMenuOpen: controlledOpen,
  onLinkMenuOpenChange,
}: BubbleMenuProps): React.JSX.Element {
  const editor = useTipTapEditor();
  const [ownOpen, setOwnOpen] = useState(false);
  const linkMenuOpen = controlledOpen ?? ownOpen;

  const { isInitialized } = useEditorState({
    editor,
    selector: snapshot => ({
      isInitialized: snapshot.editor.isInitialized,
    }),
  });

  if (!isInitialized) {
    return <></>;
  }

  return (
    <TipTapBubbleMenu
      editor={editor}
      pluginKey={BUBBLE_MENU_KEY}
      shouldShow={linkMenuOpen ? always : hidden ? never : onSelection}
      options={{ onShow }}
    >
      <BubbleMenuInner>
        <PopoverContainer>
          <Row gap='0.5ch'>
            <NodeSelectMenu />
            <MarkToggleButtons />
            <LinkPopoverButton
              open={linkMenuOpen}
              onOpenChange={onLinkMenuOpenChange ?? setOwnOpen}
            />
            {children}
          </Row>
          {extraItems}
        </PopoverContainer>
      </BubbleMenuInner>
    </TipTapBubbleMenu>
  );
}

const BubbleMenuInner = styled(Column)`
  background-color: ${p => resourceTheme(p.theme).colors.bg};
  border-radius: ${p => resourceTheme(p.theme).radius};
  padding: ${p => resourceTheme(p.theme).size(2)};
  box-shadow: ${p => resourceTheme(p.theme).boxShadowSoft};
  border: ${p =>
    resourceTheme(p.theme).darkMode
      ? `1px solid ${resourceTheme(p.theme).colors.bg2}`
      : 'none'};
  @supports (backdrop-filter: blur(5px)) {
    background-color: ${p =>
      transparentize(0.15, resourceTheme(p.theme).colors.bg)};
    backdrop-filter: blur(5px);
  }
`;
