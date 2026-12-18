import { useState } from 'react';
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
import { DueDateChip } from '../DueDateChip';
import { TaskAction } from './TaskSchedule';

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
  onCreate: (title: string, dueDate?: string) => Promise<void | boolean>;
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
  const [due, setDue] = useState(preset);
  const [saving, setSaving] = useState(false);
  const [failed, setFailed] = useState(false);

  return (
    <Popover
      open={open}
      aria-label={label}
      onOpenChange={next => {
        if (saving) return;

        if (next) {
          setTitle('');
          setDue(preset);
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
          const result = await onCreate(name, due).catch(() => false);
          setSaving(false);
          if (result === false) setFailed(true);
          else setOpen(false);
        }}
      >
        <Input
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
          <DueDateChip value={due} onChange={saving ? undefined : setDue} />
          <Row gap='0.5rem'>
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
          </Row>
        </Row>
      </Form>
    </Popover>
  );
}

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
