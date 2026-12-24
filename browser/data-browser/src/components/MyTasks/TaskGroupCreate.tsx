import { useRef, useState } from 'react';
import { FaPlus } from 'react-icons/fa6';
import { styled } from 'styled-components';
import { Button } from '@tomic/ui/components/Button';
import {
  InlineErrMessage,
  Input,
} from '@tomic/ui/components/forms/InputStyles';
import { Popover, PopoverTrigger } from '@tomic/ui/components/Popover';
import { Row } from '@tomic/ui/components/Row';
import {
  calendarDateToLocalDate,
  localCalendarDate,
} from '@tomic/ui/helpers/dates/calendarDate';
import { addDays, weekOffset } from '@tomic/ui/helpers/dates/calendarGrid';
import { type DueGroup, formatDueDate } from '../../helpers/tasks/myTasks';
import type { TaskScheduleDraft } from '@tomic/lib';
import type { CreateTask } from './QuickTask';
import { DraftSchedule, TaskAction } from './TaskSchedule';

/** Match the local, Monday-to-Sunday groups in My tasks. */
function presetDate(group: DueGroup, today: string): string | undefined {
  const date = calendarDateToLocalDate(today)!;

  switch (group) {
    case 'overdue':
      return localCalendarDate(addDays(date, -1));
    case 'today':
      return today;
    case 'thisWeek':
      // On Sunday there is no This week group left.
      return localCalendarDate(addDays(date, 1));
    case 'later':
      return localCalendarDate(addDays(date, 7 - weekOffset(date, 1)));
    case 'noDate':
      return undefined;
  }
}

interface Props {
  group: DueGroup;
  today: string;
  placeholder?: string;
  onCreate: CreateTask;
}

export function TaskGroupCreate({
  group,
  today,
  placeholder,
  onCreate,
}: Props) {
  const preset = presetDate(group, today);
  const label = preset
    ? `Add task due ${formatDueDate(preset)}`
    : 'Add task without a due date';
  const [open, setOpen] = useState(false);
  const [title, setTitle] = useState('');
  const start: TaskScheduleDraft = { due: preset ?? null };
  const [draft, setDraft] = useState(start);
  const input = useRef<HTMLInputElement>(null);
  const [saving, setSaving] = useState(false);
  const [failed, setFailed] = useState(false);

  return (
    <Surface
      open={open}
      aria-label={label}
      onEscapeKeyDown={event => {
        // Closes only the menu or date field inside.
        if ((event.target as Element).closest('[role=menu], [type=date]'))
          event.preventDefault();
      }}
      onOpenChange={next => {
        if (saving) return;

        if (next) {
          setTitle('');
          setDraft(start);
          setFailed(false);
        }

        setOpen(next);
      }}
      Trigger={
        <PopoverTrigger asChild>
          <TaskAction
            type='button'
            title={label}
            aria-label={label}
            data-testid={`add-task-${group}`}
          >
            <FaPlus aria-hidden />
          </TaskAction>
        </PopoverTrigger>
      }
    >
      <Form
        onSubmit={async event => {
          event.preventDefault();
          event.stopPropagation();
          const name = title.trim();
          if (!name || saving) return;
          setFailed(false);
          setSaving(true);
          const result = await onCreate(name, draft).catch(() => false);
          setSaving(false);
          if (result) setOpen(false);
          else setFailed(true);
        }}
      >
        <Input
          ref={input}
          aria-label='New task'
          placeholder={placeholder ?? 'New task'}
          autoComplete='off'
          enterKeyHint='done'
          readOnly={saving}
          value={title}
          onChange={event => setTitle(event.target.value)}
        />
        {failed && (
          <InlineErrMessage role='alert'>
            Could not add the task
          </InlineErrMessage>
        )}
        <Row center wrapItems justify='space-between' gap='0.5rem'>
          <div inert={saving}>
            <DraftSchedule
              today={today}
              draft={draft}
              onChange={(next = start) => {
                setDraft(next);
                requestAnimationFrame(() => input.current?.focus());
              }}
            />
          </div>
          <Buttons gap='0.5rem'>
            <Button subtle disabled={saving} onClick={() => setOpen(false)}>
              Cancel
            </Button>
            <Button
              type='submit'
              disabled={!title.trim() || saving}
              loading={saving ? 'Add' : undefined}
            >
              Add
            </Button>
          </Buttons>
        </Row>
      </Form>
    </Surface>
  );
}

// Below the menu of the schedule, which opens outside the popover.
const Surface = styled(Popover)`
  z-index: ${p => p.theme.zIndex.dialog};
`;

const Buttons = styled(Row)`
  margin-inline-start: auto;
`;

const Form = styled.form`
  display: grid;
  grid-template-columns: minmax(0, 1fr);
  gap: 0.75rem;
  box-sizing: border-box;
  width: min(23rem, 100vw - 2rem);
  max-height: var(--radix-popover-content-available-height);
  overflow: auto;
  padding: 0.875rem;

  input {
    min-width: 0;
  }
`;
