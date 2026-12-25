import type { JSX } from 'react';
import { LuListChecks } from 'react-icons/lu';
import { css, styled } from 'styled-components';
import type { Resource } from '@tomic/react';
import { useSubtasks } from '../hooks/useSubtasks.js';
import { resourceTheme } from '../theme.js';

/** How many subtasks of a task are done, as `2/4`. Nothing without any. With
 * `onToggle` it is the button that unfolds them. */
export function SubtaskCount({
  resource,
  expanded,
  onToggle,
  className,
}: {
  resource: Resource;
  expanded?: boolean;
  onToggle?: () => void;
  className?: string;
}): JSX.Element | null {
  const { subtasks, done } = useSubtasks(resource);
  const total = subtasks.length;
  if (!total) return null;
  const label = `${done} of ${total} subtasks done`;
  const content = (
    <>
      <LuListChecks aria-hidden />
      {done}/{total}
    </>
  );

  return onToggle ? (
    <Toggle
      type='button'
      className={className}
      data-testid='subtask-count'
      title={label}
      aria-label={label}
      aria-expanded={expanded}
      onClick={onToggle}
    >
      {content}
    </Toggle>
  ) : (
    <Count
      className={className}
      role='img'
      data-testid='subtask-count'
      title={label}
      aria-label={label}
    >
      {content}
    </Count>
  );
}

const count = css`
  display: inline-flex;
  align-items: center;
  flex-shrink: 0;
  gap: 0.3rem;
  font-size: 0.8rem;
  font-variant-numeric: tabular-nums;
  color: ${p => resourceTheme(p.theme).colors.textLight};
`;

const Count = styled.span`
  ${count}
`;

const Toggle = styled.button`
  ${count}
  font-family: inherit;
  border: none;
  background: none;
  cursor: pointer;
  padding: 0.1rem 0.4rem;
  margin-inline-start: -0.4rem;
  border-radius: ${p => resourceTheme(p.theme).radius};

  &:hover,
  &:focus-visible,
  &[aria-expanded='true'] {
    color: ${p => resourceTheme(p.theme).colors.main};
    background: ${p => resourceTheme(p.theme).colors.mainSelectedBg};
  }

  @media (pointer: coarse) {
    min-height: 2rem;
  }
`;
