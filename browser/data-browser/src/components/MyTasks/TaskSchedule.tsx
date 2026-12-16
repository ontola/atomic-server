import { useEffect, useMemo, useRef, useState } from 'react';
import {
  LuAlarmClock,
  LuAlarmClockOff,
  LuCalendarDays,
  LuCalendarPlus,
} from 'react-icons/lu';
import { styled } from 'styled-components';
import type { DropdownTriggerProps } from '@tomic/ui/components/Dropdown/DropdownTrigger';
import { calendarDateToLocalDate } from '@tomic/ui/helpers/dates/calendarDate';
import { DropdownMenu, type DropdownItem } from '../Dropdown';
import { formatDueDate, localDateKey } from '../../helpers/tasks/myTasks';

type Props = {
  kind: 'due' | 'snooze';
  title: string;
  today: string;
  value?: string;
  onChange: (date?: string) => void;
};

function dayAfter(today: Date, days: number) {
  const date = new Date(today);
  date.setDate(date.getDate() + days);

  return localDateKey(date);
}

function dateTrigger(label: string, icon: React.ReactNode, overdue: boolean) {
  const Trigger = ({
    id,
    menuId,
    isActive,
    onClick,
    ref,
  }: DropdownTriggerProps) => (
    <TaskAction
      type='button'
      id={id}
      ref={ref}
      title={label}
      aria-label={label}
      aria-controls={menuId}
      aria-expanded={isActive}
      aria-haspopup='menu'
      data-overdue={overdue || undefined}
      onClick={onClick}
    >
      {icon}
    </TaskAction>
  );

  return Trigger;
}

/** Deadlines are shared. Snoozes only affect the current person's Open list. */
export function TaskSchedule({ kind, title, today, value, onChange }: Props) {
  const [picking, setPicking] = useState(false);
  const input = useRef<HTMLInputElement>(null);
  const snooze = kind === 'snooze';
  const now = calendarDateToLocalDate(today)!;
  const tomorrow = dayAfter(now, 1);
  const monday = dayAfter(now, 8 - (now.getDay() || 7));
  const label = snooze ? `Snooze ${title}` : `Set due date for ${title}`;
  const Trigger = useMemo(
    () =>
      dateTrigger(
        label,
        snooze ? (
          <LuAlarmClock aria-hidden />
        ) : value ? (
          <>
            <LuCalendarDays aria-hidden /> Due {formatDueDate(value)}
          </>
        ) : (
          <LuCalendarPlus aria-hidden />
        ),
        !snooze && !!value && value < today,
      ),
    [label, snooze, value, today],
  );

  useEffect(() => {
    if (!picking) return;
    input.current?.focus();

    try {
      input.current?.showPicker?.();
    } catch {
      // The visible date input also works without a system picker.
    }
  }, [picking]);

  if (snooze && value) {
    return (
      <TaskAction
        type='button'
        title='Unsnooze'
        aria-label={`Unsnooze ${title}`}
        onClick={() => onChange(undefined)}
      >
        <LuAlarmClockOff aria-hidden /> Until {formatDueDate(value)}
      </TaskAction>
    );
  }

  if (picking) {
    return (
      <DateInput
        ref={input}
        type='date'
        aria-label={snooze ? 'Snooze until' : 'Due date'}
        min={snooze ? tomorrow : undefined}
        defaultValue={value}
        onBlur={() => setPicking(false)}
        onKeyDown={event => {
          if (event.key === 'Escape') {
            event.preventDefault();
            setPicking(false);
          }
        }}
        onChange={event => {
          if (!event.target.value || !event.target.validity.valid) return;
          onChange(event.target.value);
          setPicking(false);
        }}
      />
    );
  }

  const items: DropdownItem[] = [
    {
      id: 'tomorrow',
      label: 'Tomorrow',
      suffix: formatDueDate(tomorrow),
      onClick: () => onChange(tomorrow),
    },
    {
      id: 'next-week',
      label: 'Next week',
      suffix: formatDueDate(monday),
      onClick: () => onChange(monday),
    },
    {
      id: 'choose',
      label: 'Choose date',
      icon: <LuCalendarDays />,
      onClick: () => setPicking(true),
    },
  ];

  if (!snooze) {
    items.unshift({
      id: 'today',
      label: 'Today',
      suffix: formatDueDate(today),
      onClick: () => onChange(today),
    });
    if (value)
      items.push({
        id: 'clear',
        label: 'Remove due date',
        onClick: () => onChange(undefined),
      });
  }

  return <DropdownMenu Trigger={Trigger} items={items} searchable={false} />;
}

export const TaskAction = styled.button`
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 0.35rem;
  padding: 0.4rem;
  min-width: 2rem;
  min-height: 2rem;
  border: none;
  border-radius: ${p => p.theme.radius};
  background: transparent;
  color: ${p => p.theme.colors.textLight};
  font: inherit;
  font-size: 0.82rem;
  white-space: nowrap;
  cursor: pointer;
  svg {
    font-size: 1.05rem;
  }
  &[data-overdue] {
    color: ${p => p.theme.colors.alert};
  }
  &:hover,
  &:focus-visible,
  &[aria-expanded='true'] {
    color: ${p => p.theme.colors.main};
    background: ${p => p.theme.colors.mainSelectedBg};
  }
  @media (pointer: coarse) {
    min-width: 2.5rem;
    min-height: 2.5rem;
  }
`;

const DateInput = styled.input`
  font: inherit;
  font-size: 0.85rem;
  padding: 0.35rem;
  border-radius: ${p => p.theme.radius};
  border: 1px solid ${p => p.theme.colors.bg2};
  background: ${p => p.theme.colors.bg};
  color: ${p => p.theme.colors.text};
`;
