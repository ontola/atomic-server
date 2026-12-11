import type { ResourceInlineInstanceProps } from './ResourceInline.js';
import { Tag } from '../../components/Tag/index.js';
import { styled } from 'styled-components';

import type { JSX } from 'react';

export function TagInline({
  subject,
}: ResourceInlineInstanceProps): JSX.Element {
  return (
    <TagInlineWrapper>
      <Tag subject={subject} />
    </TagInlineWrapper>
  );
}

/** Exported so a one-line value can fit the pill to its line. */
export const TagInlineWrapper = styled.span`
  display: inline-block;
  padding-block: 2px;

  &:hover,
  &:focus-visible {
    filter: brightness(1.05);
  }
`;
