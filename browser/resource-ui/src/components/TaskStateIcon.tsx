import { FaRegCircle, FaRegCircleCheck } from 'react-icons/fa6';
import { styled } from 'styled-components';
import { resourceTheme } from '../theme.js';

/** Shared by search results, My tasks and Issues. */
export function TaskStateIcon({
  done,
  issue,
  className,
}: {
  done: boolean;
  issue?: boolean;
  className?: string;
}) {
  return (
    <State
      role='img'
      className={className}
      $done={done}
      aria-label={done ? (issue ? 'Closed' : 'Done') : 'Open'}
    >
      {done ? <FaRegCircleCheck aria-hidden /> : <FaRegCircle aria-hidden />}
    </State>
  );
}

const State = styled.span<{ $done: boolean }>`
  display: inline-flex;
  flex-shrink: 0;
  color: ${p => {
    const { colors } = resourceTheme(p.theme);

    return p.$done ? (colors.success ?? colors.main) : colors.textLight;
  }};
`;
