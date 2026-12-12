import { CSSVar } from '@tomic/ui/helpers/CSSVar';

export const SIDEBAR_WIDTH_PROP = new CSSVar('sidebar-width');
/** Minimum viewport width at which the sidebar can dock beside the page. */
export const SIDEBAR_TOGGLE_WIDTH = 600;

/**
 * One height for the rows that frame the sidebar's bottom area: panel headers
 * and the user row. Touch screens get a larger target for both.
 */
export const SIDEBAR_BAR_HEIGHT = '2.25rem';
export const SIDEBAR_BAR_HEIGHT_TOUCH = '2.5rem';
