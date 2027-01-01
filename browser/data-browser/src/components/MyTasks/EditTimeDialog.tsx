import { useId, useState } from 'react';
import { LuTrash2 } from 'react-icons/lu';
import { styled } from 'styled-components';
import toast from 'react-hot-toast';
import { unknownSubject, useResource, useStore, useTitle } from '@tomic/react';
import { Button } from '@tomic/ui/components/Button';
import { Column, Row } from '@tomic/ui/components/Row';
import {
  InputStyled,
  InputWrapper,
} from '@tomic/ui/components/forms/InputStyles';
import { Dialog, type InternalDialogProps } from '../Dialog';
import { useLocale } from '../LocaleContext';
import {
  editTaskInterval,
  formatElapsed,
  intervalProblem,
  localMinute,
  parseMinute,
  trashTaskInterval,
  wholeMinutes,
  withDuration,
  type IntervalProblem,
  type WorkInterval,
} from '../../helpers/tasks/taskTimer';

function problemText(problem: IntervalProblem): string {
  switch (problem) {
    case 'missing':
      return 'Fill in both a start and an end.';
    case 'order':
      return 'The end has to be after the start.';
    case 'future':
      return 'The end can’t be in the future.';
    case 'running':
      return 'This ends after the timer that is running now was started. Choose an earlier end, or pause that timer first.';
  }
}

/** Corrects or deletes one finished interval. */
export function EditTimeDialog({
  me,
  interval,
  dialogProps,
  close,
}: {
  me: string;
  interval: WorkInterval;
  dialogProps: InternalDialogProps;
  close: (success?: boolean) => void;
}) {
  const store = useStore();
  const { locale } = useLocale();
  const id = useId();
  const task = useResource(interval.task ?? unknownSubject, {
    drive: interval.project,
  });
  const [title] = useTitle(task);
  const readable = !!interval.task && !task.loading && !task.error;
  const [draft, setDraft] = useState({
    start: interval.start,
    end: interval.end,
  });
  // What is being typed, until the field is left: "" and "90" are fine then.
  const [typed, setTyped] = useState<{ hours: string; minutes: string }>();
  const [problem, setProblem] = useState<IntervalProblem>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  const change = {
    ...(draft.start !== interval.start && { start: draft.start }),
    ...(draft.end !== interval.end && { end: draft.end }),
  };
  const changed = Object.keys(change).length > 0;
  const message = problem ? problemText(problem) : error;
  const whole = wholeMinutes(draft);
  const duration = typed ?? {
    hours: String(Math.floor(whole / 60)),
    minutes: String(whole % 60),
  };
  const elapsed = draft.end - draft.start;

  const edit = (next: typeof draft) => {
    const same = next.start === interval.start && next.end === interval.end;
    setDraft(next);
    setProblem(same ? undefined : intervalProblem(next));
    setError('');
  };

  const editDuration = (next: { hours: string; minutes: string }) => {
    setTyped(next);
    const minutes = Math.round(
      Math.max(0, Number(next.hours)) * 60 + Math.max(0, Number(next.minutes)),
    );
    edit(withDuration(draft, minutes, interval));
  };

  const run = async (action: () => Promise<IntervalProblem | void>) => {
    if (busy) return;
    setBusy(true);
    setError('');

    try {
      const refused = await action();
      if (refused) setError(problemText(refused));
      else close(true);
    } catch (reason) {
      setError(
        `Couldn’t save this change: ${reason instanceof Error ? reason.message : 'unknown error'}`,
      );
    }

    setBusy(false);
  };

  const remove = async () => {
    await trashTaskInterval(store, me, interval.subject);
    toast.success('Moved to Trash');
  };

  return (
    <Dialog
      {...dialogProps}
      width='26rem'
      labelledBy={`${id}title`}
      aria-busy={busy}
    >
      <Dialog.Title>
        <h2 id={`${id}title`}>Edit time</h2>
      </Dialog.Title>
      <Dialog.Content>
        <form
          id={`${id}form`}
          noValidate
          onSubmit={event => {
            event.preventDefault();
            if (problem) return;
            if (!changed) close();
            else
              void run(() =>
                editTaskInterval(store, me, interval.subject, change),
              );
          }}
        >
          <Column gap='0.85rem'>
            <TaskName>{(readable ? title : interval.name) || 'Task'}</TaskName>
            <Label>
              Start
              <Field>
                <InputStyled
                  type='datetime-local'
                  required
                  disabled={busy}
                  value={localMinute(draft.start)}
                  onChange={event => {
                    setTyped(undefined);
                    edit({
                      ...draft,
                      start: parseMinute(event.target.value, interval.start),
                    });
                  }}
                />
              </Field>
            </Label>
            <Label>
              End
              <Field>
                <InputStyled
                  type='datetime-local'
                  required
                  disabled={busy}
                  value={localMinute(draft.end)}
                  onChange={event => {
                    setTyped(undefined);
                    edit({
                      ...draft,
                      end: parseMinute(event.target.value, interval.end),
                    });
                  }}
                />
              </Field>
            </Label>
            <Column gap='0.25rem' role='group' aria-labelledby={`${id}length`}>
              <span id={`${id}length`}>Duration</span>
              <Row gap='0.75rem'>
                {(['hours', 'minutes'] as const).map(unit => (
                  <Unit key={unit}>
                    <Field>
                      <InputStyled
                        type='number'
                        inputMode='numeric'
                        min='0'
                        disabled={busy}
                        value={duration[unit]}
                        onFocus={event => event.target.select()}
                        onChange={event =>
                          editDuration({
                            ...duration,
                            [unit]: event.target.value,
                          })
                        }
                        onBlur={() => setTyped(undefined)}
                      />
                    </Field>
                    <span>{unitLabel(unit)}</span>
                  </Unit>
                ))}
              </Row>
              {/* The fields only have whole minutes. */}
              {elapsed > 0 && elapsed % 60_000 >= 1000 && (
                <Exact>Exactly {formatElapsedExact(elapsed, locale)}</Exact>
              )}
            </Column>
            {message && <Problem role='alert'>{message}</Problem>}
          </Column>
        </form>
      </Dialog.Content>
      <Actions>
        <Remove
          subtle
          type='button'
          disabled={busy}
          onClick={() => run(remove)}
        >
          <LuTrash2 aria-hidden /> Delete
        </Remove>
        <Button subtle type='button' disabled={busy} onClick={() => close()}>
          Cancel
        </Button>
        <Button type='submit' form={`${id}form`} disabled={busy || !!problem}>
          Save
        </Button>
      </Actions>
    </Dialog>
  );
}

function unitLabel(unit: 'hours' | 'minutes'): string {
  if (unit === 'minutes') return 'Minutes';

  // @wc-context: duration
  return 'Hours';
}

/** With its seconds, which `formatElapsed` leaves out from an hour on. */
function formatElapsedExact(milliseconds: number, locale: string) {
  const hours = Math.floor(milliseconds / 3_600_000) * 3_600_000;
  const rest = formatElapsed(milliseconds - hours, locale);

  return hours ? `${formatElapsed(hours, locale)} ${rest}` : rest;
}

const TaskName = styled.strong`
  overflow-wrap: anywhere;
`;

const Label = styled.label`
  display: flex;
  flex-direction: column;
  gap: 0.25rem;
`;

const Field = styled(InputWrapper)`
  min-width: 0;
  min-height: 2.75rem;

  input {
    min-width: 0;
    height: 2.625rem;
    font-size: 1rem;
  }
`;

const Unit = styled.label`
  display: flex;
  align-items: center;
  gap: 0.5rem;

  ${Field} {
    flex: none;
    width: 4.5rem;
  }
`;

const Exact = styled.small`
  color: ${p => p.theme.colors.textLight};
`;

const Problem = styled.p`
  margin: 0;
  color: ${p => p.theme.colors.alert};
`;

const Actions = styled(Dialog.Actions)`
  && {
    gap: 0.5rem;
  }

  button {
    min-height: 2.75rem;
  }
`;

const Remove = styled(Button)`
  gap: 0.4rem;
  margin-inline-end: auto;
`;
