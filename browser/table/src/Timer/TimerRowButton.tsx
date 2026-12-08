import { styled } from 'styled-components';
import { FaPlay, FaStop, FaRotateRight } from 'react-icons/fa6';
import { IconButton } from '@tomic/ui/components/IconButton/IconButton';
import { tableTheme } from '../theme.js';

export type TimerRowAction = 'start' | 'stop' | 'resume';

export function TimerRowButton({
  started,
  running,
  pending,
  onAction,
}: {
  started: boolean;
  running: boolean;
  pending?: boolean;
  onAction(action: TimerRowAction): void;
}) {
  if (running) {
    return (
      <Actions data-running='true' data-testid='timer-cell-action'>
        <StopButton
          title='Stop'
          type='button'
          disabled={pending}
          data-testid='timer-stop'
          onClick={() => onAction('stop')}
        >
          <FaStop />
        </StopButton>
      </Actions>
    );
  }

  return (
    <Actions data-running='false' data-testid='timer-cell-action'>
      <IconButton
        title={started ? 'Start again' : 'Start'}
        type='button'
        disabled={pending}
        data-testid={!started ? 'timer-start' : 'timer-resume'}
        onClick={() => (!started ? onAction('start') : onAction('resume'))}
      >
        {!started ? <FaPlay /> : <FaRotateRight />}
      </IconButton>
    </Actions>
  );
}

const Actions = styled.div`
  display: flex;
  align-items: center;
  justify-content: center;
`;

const StopButton = styled(IconButton)`
  color: ${p => tableTheme(p.theme).colors.alert};
`;
