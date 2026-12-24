import { styled } from 'styled-components';
import { uiTheme } from '../theme.js';
import { transition } from '../helpers/transition.js';
import { Row } from './Row.js';

import type { JSX } from 'react';

interface PalettePickerProps {
  palette: string[];
  onChange: (color: string) => void;
  /** The current colour, marked in the palette. */
  value?: string;
  /** The accessible name of a colour; its hex code without this. */
  getColorName?: (color: string) => string;
}

export function PalettePicker({
  palette,
  onChange,
  value,
  getColorName = color => color,
}: PalettePickerProps): JSX.Element {
  const createHandleClick = (color: string) => () => onChange(color);

  return (
    <Row wrapItems gap='0.8rem'>
      {palette.map(color => (
        <PaletteButton
          key={color}
          type='button'
          color={color}
          title={getColorName(color)}
          aria-label={getColorName(color)}
          aria-pressed={
            value === undefined
              ? undefined
              : value.toLowerCase() === color.toLowerCase()
          }
          onClick={createHandleClick(color)}
        />
      ))}
    </Row>
  );
}

interface PaletteButtonProps {
  color: string;
}

const PaletteButton = styled.button<PaletteButtonProps>`
  background-color: ${({ color }) => color};
  border: none;
  height: 1.5rem;
  aspect-ratio: 1/1;
  border-radius: 50%;
  cursor: pointer;
  transform-origin: center;
  transform: scale(1);
  ${transition('transform')};

  &:hover,
  &:focus-visible {
    outline: none;
    transform: scale(1.3);
  }

  &[aria-pressed='true'] {
    outline: 2px solid ${p => uiTheme(p.theme).colors.text};
    outline-offset: 2px;
  }

  &:active {
    transform: scale(1.1);
  }
`;
