import { styled } from 'styled-components';
import { SIDEBAR_BAR_HEIGHT, SIDEBAR_BAR_HEIGHT_TOUCH } from './SidebarCSSVars';

/** The account row and panel titles share the same icon and label columns. */
export const HeaderRow = styled.div`
  display: flex;
  align-items: center;
  gap: 0.25rem;
  min-height: ${SIDEBAR_BAR_HEIGHT};

  @media (pointer: coarse) {
    min-height: ${SIDEBAR_BAR_HEIGHT_TOUCH};
  }
`;

export const HeaderTitle = styled.span`
  font-size: 0.875rem;
  font-weight: 600;
  color: inherit;
  text-align: start;
  white-space: nowrap;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
`;

export const HeaderButton = styled.button`
  background: none;
  border: none;
  margin: 0;
  padding: 0.35rem 0.5rem;
  display: flex;
  align-items: center;
  justify-content: flex-start;
  cursor: pointer;
  border-radius: ${p => p.theme.radius};
  box-sizing: border-box;
  flex: 1;
  min-width: 0;
  text-align: start;
  gap: 0.5rem;

  color: ${p => p.theme.colors.textLight};
  > svg {
    flex-shrink: 0;
  }

  > svg:first-child {
    font-size: 1rem;
  }

  &[aria-current='page'] {
    color: ${p => p.theme.colors.main};
  }

  align-self: stretch;

  @media (hover: hover) {
    &:hover {
      background-color: ${p => p.theme.colors.bg1};
    }

    &:hover ${HeaderTitle} {
      color: ${p => p.theme.colors.text};
    }
  }

  &:focus-visible {
    outline: 2px solid ${p => p.theme.colors.main};
    outline-offset: 2px;
  }
`;
