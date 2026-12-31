import { css, styled } from 'styled-components';
import { SIDEBAR_ROW_HEIGHT } from './SidebarCSSVars';

export interface SideBarItemProps {
  disabled?: boolean;
  current?: boolean;
}

/** The look of every row in the sidebar, whether it is a link or a button. */
const rowStyle = css<SideBarItemProps>`
  box-sizing: border-box;
  display: flex;
  gap: 0.4rem;
  min-height: ${SIDEBAR_ROW_HEIGHT.var()};
  align-items: center;
  justify-content: flex-start;
  color: ${p => (p.disabled ? p.theme.colors.main : p.theme.colors.textLight)};
  padding: 0.1rem 0.2rem;
  text-overflow: ellipsis;
  text-decoration: none;
  border-radius: ${p => p.theme.radius};
  overflow: hidden;
  &:focus-visible {
    background-color: ${p => p.theme.colors.bg1};
  }
  /* Touch devices keep :hover after a tap, so only apply it with a real hover. */
  @media (hover: hover) {
    &:hover {
      background-color: ${p => p.theme.colors.bg1};
    }
  }
  &:active {
    background-color: ${p => p.theme.colors.bg2};
  }

  ${p => p.current && `color: ${p.theme.colors.main};`}
  &[aria-current='page'] {
    color: ${p => p.theme.colors.main};
  }
`;

/** SideBarItem should probably be wrapped in an AtomicLink for optimal behavior */
export const SideBarItem = styled.span<SideBarItemProps>`
  ${rowStyle}
`;

/** A row that is a button: panel headers, the account and "Show more". */
export const SideBarButton = styled.button`
  flex: 1;
  width: 100%;
  min-width: 0;
  margin: 0;
  border: none;
  background: none;
  font: inherit;
  text-align: start;
  cursor: pointer;
  ${rowStyle}

  &:focus-visible {
    outline: 2px solid ${p => p.theme.colors.main};
    outline-offset: -2px;
  }
`;
