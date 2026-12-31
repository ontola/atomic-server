import { useMemo, type JSX } from 'react';
import { DropdownPortalContext } from '@tomic/ui/components/Dropdown/dropdownContext';
import { ResourceContextMenu } from './index';
import { useResourceContextMenuState } from '@tomic/resource-ui/components/ResourceContextMenu/ResourceContextMenuContext';

/**
 * Renders the single, app-wide resource context menu at the cursor. MUST be
 * mounted inside every provider the menu's actions depend on — the AI sidebar
 * (`AISidebarContextProvider`), the dialog + dropdown portal providers, and the
 * router — otherwise those actions (Add to chat, Use in code, Delete, navigate)
 * silently no-op. It lives inside `NavWrapper`; the state comes from the
 * higher-mounted `ResourceContextMenuProvider`.
 */
export function ResourceContextMenuHost(): JSX.Element | null {
  const { state } = useResourceContextMenuState();
  const openId = state?.openId;
  // A modal dialog (a table row's dialog) sits in the top layer: a menu opened
  // from inside it must render inside it too, or it ends up behind it. Picked
  // when the menu opens, so a dialog one of its items opens does not move it.
  const dialogPortal = useMemo(
    () => (openId === undefined ? undefined : topDialogPortal()),
    [openId],
  );

  if (!state) {
    return null;
  }

  // Keyed by `openId` so each open remounts the menu — the invisible trigger
  // re-fires and re-positions at the new cursor point. Keeping it mounted
  // through the menu's own close (rather than clearing state) is what lets the
  // dialogs its items open — Delete confirmation, "Use in code" — survive; they
  // live inside this component and would otherwise unmount the instant the menu
  // closed.
  const menu = (
    <ResourceContextMenu
      key={state.openId}
      subject={state.subject}
      anchorPoint={state.point}
      bindActive={active => {
        if (!active) state.opener?.focus({ preventScroll: true });
      }}
      {...state.options}
    />
  );

  if (dialogPortal) {
    return (
      <DropdownPortalContext value={{ current: dialogPortal }}>
        {menu}
      </DropdownPortalContext>
    );
  }

  return menu;
}

/** The dropdown portal of the topmost open modal dialog, if any. */
function topDialogPortal(): HTMLDivElement | undefined {
  const portals = document.querySelectorAll<HTMLDivElement>(
    'dialog[open] [data-dropdown-portal]',
  );

  return portals[portals.length - 1];
}
