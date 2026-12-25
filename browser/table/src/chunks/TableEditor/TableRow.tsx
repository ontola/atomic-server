import { tableTheme } from '../../theme.js';
import { forwardRef } from 'react';
import { styled } from 'styled-components';

type TableRowProps = React.PropsWithChildren<
  Omit<React.HTMLAttributes<HTMLDivElement>, 'children'>
>;

export const TableRow = forwardRef<HTMLDivElement, TableRowProps>(
  ({ children, ...props }, ref) => {
    return (
      <StyledDiv role='row' {...props} ref={ref}>
        {children}
      </StyledDiv>
    );
  },
);

TableRow.displayName = 'TableRow';

const StyledDiv = styled.div`
  display: grid;
  grid-template-columns: var(--table-template-columns);
  height: var(--table-row-height);
  --table-row-highlight: color-mix(
    in srgb,
    ${p => tableTheme(p.theme).colors.bg1} 55%,
    ${p => tableTheme(p.theme).colors.bg}
  );

  /* Opacity preserves the hit targets and tab order. On touch all actions
     stay visible, and entering any cell reveals the whole row's actions. */
  @media (hover: hover) and (pointer: fine) {
    &:not(:hover, :focus-within) {
      [data-row-affordance]:not([data-persistent]),
      [data-row-select]:not([data-active='true']) {
        opacity: 0;
      }
    }

    &:hover {
      --table-row-bg: var(--table-row-highlight);
    }
  }

  &:focus-within,
  &:has([data-row-affordance][data-showing]) {
    --table-row-bg: var(--table-row-highlight);
  }

  &:has([data-row-select][aria-checked='true']) {
    --table-row-bg: ${p => tableTheme(p.theme).colors.bg1};
  }

  & > div {
    border-bottom: 1px solid ${p => tableTheme(p.theme).colors.bg2};
    border-right: 1px solid ${p => tableTheme(p.theme).colors.bg2};

    &:last-child {
      border-right: none;
    }
  }

  &:last-child > div {
    border-bottom: none;
  }

  /* A selected cell showing its full text (TruncatedText) unfolds over the
   * rows below; rows are positioned, so later ones would paint on top. */
  &:has(> [role='gridcell']:focus [data-full-text]) {
    z-index: 2;
  }
`;
