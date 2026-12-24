import { styled } from 'styled-components';
import { TableRow } from './TableRow.js';
import { TableHeadingWrapper } from './TableHeading.js';
import { tableTheme } from '../../theme.js';

export const TotalsRow = styled(TableRow)`
  background-color: ${p => tableTheme(p.theme).colors.bg1};

  & > div {
    border-bottom: none;
    border-right: 1px solid ${p => tableTheme(p.theme).colors.bg2};

    &:last-child {
      border-right: none;
    }
  }

  /* Each extra totals row is separated from the one above it. */
  & + & > div {
    border-top: 1px solid ${p => tableTheme(p.theme).colors.bg2};
  }

  span[data-hint='true'] {
    opacity: 0;
  }

  &:hover span[data-hint='true'] {
    opacity: 0.6;
  }

  & > div:hover span[data-hint='true'] {
    opacity: 1;
  }
`;

export const TotalsCell = styled(TableHeadingWrapper)`
  background-color: transparent;
  font-weight: normal;
  padding: 0;
  overflow: hidden;
`;

/** Fills its cell so the whole area is the click target. */
export const TotalsButton = styled.button`
  all: unset;
  display: flex;
  align-items: center;
  justify-content: flex-end;
  width: 100%;
  height: 100%;
  padding-inline: var(--table-inner-padding);
  cursor: pointer;
  overflow: hidden;

  &:focus-visible {
    outline: 2px solid ${p => tableTheme(p.theme).colors.main};
    outline-offset: -2px;
  }
`;

export const TotalsCountCell = styled(TableHeadingWrapper)`
  background-color: transparent;
  font-weight: normal;
  white-space: nowrap;
  font-size: 0.8rem;
  justify-content: flex-end;
  padding: 0;
  color: ${p => tableTheme(p.theme).colors.textLight};
`;

export const TotalsFillerCell = styled(TableHeadingWrapper)`
  background-color: transparent;
`;

export const TotalsValue = styled.span`
  display: flex;
  align-items: baseline;
  gap: 0.4rem;
  overflow: hidden;
  white-space: nowrap;
`;

/** Gives way in a narrow column: half a number reads as another number. */
export const TotalsLabel = styled.span`
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  font-size: 0.7rem;
  text-transform: uppercase;
  letter-spacing: 0.03em;
  /* textLight, not textLight2: in dark mode the latter is darkened almost to
   * the background, which left this label unreadable. */
  color: ${p => tableTheme(p.theme).colors.textLight};
`;

export const TotalsAmount = styled.span`
  flex: none;
  font-variant-numeric: tabular-nums;
  font-weight: bold;
  color: ${p => tableTheme(p.theme).colors.text};
`;

/** A column that cannot carry a total, marked as such on hover. */
export const TotalsUnavailable = styled.span`
  color: ${p => tableTheme(p.theme).colors.textLight};
  opacity: 0;
  transition: opacity 0.1s;
  padding-inline: var(--table-inner-padding);
  cursor: help;

  [role='row']:hover & {
    opacity: 0.45;
  }
`;

export const TotalsHint = styled.span`
  transition: opacity 0.1s;
  color: ${p => tableTheme(p.theme).colors.textLight};
`;
