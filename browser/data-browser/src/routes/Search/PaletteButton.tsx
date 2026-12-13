import { styled } from 'styled-components';

/** Shared keyboard selection and pointer feedback for every search row. */
export const PaletteButton = styled.button<{ $selected?: boolean }>`
  display: flex;
  align-items: center;
  gap: 0.75rem;
  width: 100%;
  min-height: 2.4rem;
  padding: 0.45rem 0.85rem;
  border: none;
  border-radius: ${p => p.theme.radius};
  background: transparent;
  color: ${p => p.theme.colors.text};
  font-size: 0.9375rem;
  text-align: left;
  cursor: pointer;

  &:hover {
    background: ${p => p.theme.colors.bg1};
  }

  ${p =>
    p.$selected &&
    `
      box-shadow: inset 3px 0 ${p.theme.colors.main};
      &, &:hover { background: color-mix(in srgb, ${p.theme.colors.main} 10%, ${p.theme.colors.bg}); }
    `}

  @media (pointer: coarse) {
    min-height: 2.75rem;
  }
`;
