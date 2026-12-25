import { styled } from 'styled-components';

/** A part of the Assign window with its own heading. */
export const Group = styled.section`
  margin-top: 0.6rem;
  h2 {
    margin: 0 0 0.3rem;
    font: inherit;
    font-weight: 600;
    font-size: 0.85rem;
    color: ${p => p.theme.colors.textLight};
  }
`;
