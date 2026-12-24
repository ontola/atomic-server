import {
  frequencies,
  localDateKey,
  periodEnd,
  routineDue,
  type Frequency,
} from '@tomic/lib';
import { useLocale } from '../LocaleContext';
import { frequencyLabel } from '../../helpers/tasks/routines';
import { useEffect, useMemo, useRef, useState } from 'react';
import {
  LuCalendarDays,
  LuCalendarPlus,
  LuRepeat2,
  LuChevronRight,
  LuChevronLeft,
} from 'react-icons/lu';
import { styled } from 'styled-components';
import type { DropdownTriggerProps } from '@tomic/ui/components/Dropdown/DropdownTrigger';
import { calendarDateToLocalDate } from '@tomic/ui/helpers/dates/calendarDate';
import { DueLabel } from '../DueDateChip';
import { DropdownMenu, type DropdownItem } from '../Dropdown';
import { formatDueDate } from '../../helpers/tasks/myTasks';

type Props = {
  repeat?: Frequency;
  repeatOn?: string;
  /** Set when it repeats an interval after the last time: when it is due, or
   * opens `again` while it is closed. */
  last?: { due: string; again: boolean };
  onRepeat?: (next?: Frequency, date?: string, from?: 'last') => void;
  title: string;
  today: string;
  value?: string;
  onChange: (date?: string) => void;
};

function dayAfter(base: Date, days: number) {
  const date = new Date(base);
  date.setDate(date.getDate() + days);

  return localDateKey(date);
}

/** ISO weekday order, with the next occurrence including today. */
export function weekdayChoices(today: string, locale: string) {
  const now = calendarDateToLocalDate(today)!;
  const weekday = new Intl.DateTimeFormat(locale, { weekday: 'long' });

  return Array.from({ length: 7 }, (_, index) => {
    const day = index + 1;
    const date = dayAfter(now, (day - now.getDay() + 7) % 7);
    const label = weekday.format(calendarDateToLocalDate(date)!);

    return {
      day,
      date,
      label: label[0].toLocaleUpperCase(locale) + label.slice(1),
    };
  });
}

export function dateChoices(today: string, due?: string) {
  const now = calendarDateToLocalDate(today)!;

  if (due) {
    // An overdue task should always move into the future. A later deadline
    // keeps its lead time. Add calendar days so a clock change costs no day.
    const base = (due > today && calendarDateToLocalDate(due)) || now;

    return [
      { id: 'snooze-day', label: 'Snooze 1 day', date: dayAfter(base, 1) },
      { id: 'snooze-week', label: 'Snooze 1 week', date: dayAfter(base, 7) },
    ];
  }

  return [
    { id: 'today', label: 'Today', date: today },
    { id: 'tomorrow', label: 'Tomorrow', date: dayAfter(now, 1) },
    {
      id: 'next-week',
      label: 'Next week',
      date: dayAfter(now, 8 - (now.getDay() || 7)),
    },
  ];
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

/** Edit a shared deadline or the calendar period for a repeating task. */
export function TaskSchedule({
  title,
  today,
  value,
  onChange,
  repeat,
  repeatOn: chosenDay,
  last,
  onRepeat,
}: Props) {
  const { locale } = useLocale();
  const repeatOn = last ? undefined : chosenDay;
  const deadline =
    last?.due ?? (repeat ? routineDue(repeat, today, repeatOn) : value);
  const weekday =
    repeat === 'weekly' && repeatOn && deadline
      ? calendarDateToLocalDate(deadline)?.toLocaleDateString(locale, {
          weekday: 'short',
        })
      : undefined;
  const dueLabel =
    deadline &&
    (weekday
      ? calendarDateToLocalDate(deadline)?.toLocaleDateString(locale, {
          weekday: 'short',
          day: 'numeric',
          month: 'short',
        })
      : formatDueDate(deadline));
  const [choosingDay, setChoosingDay] = useState<Frequency>();
  const [choosingRepeat, setChoosingRepeat] = useState(false);
  const [picking, setPicking] = useState<boolean | Frequency>(false);
  const triggerLabel = repeat
    ? `Change repeat schedule for ${title} · ${frequencyLabel(repeat, last && 'last')}`
    : `Set due date for ${title}`;
  const DeadlineIcon = repeat ? LuRepeat2 : LuCalendarDays;
  const Trigger = useMemo(
    () =>
      dateTrigger(
        triggerLabel,
        deadline ? (
          <>
            <DeadlineIcon aria-hidden />
            <DueLabel date={dueLabel!} again={last?.again} />
          </>
        ) : (
          <LuCalendarPlus aria-hidden />
        ),
        !!deadline && deadline < today,
      ),
    [triggerLabel, deadline, DeadlineIcon, today, dueLabel, last?.again],
  );

  if (picking) {
    const rule = typeof picking === 'string' ? picking : undefined;

    return (
      <TaskDateInput
        min={rule ? today : undefined}
        value={rule ? undefined : value}
        onChange={date => (rule ? onRepeat?.(rule, date) : onChange(date))}
        onClose={() => setPicking(false)}
      />
    );
  }

  const items: DropdownItem[] = [
    {
      id: 'due-heading',
      header: true,
      disabled: true,
      label: 'Shared due date',
      onClick: () => undefined,
    },
    ...dateChoices(today, value).map(({ id, label, date }) => ({
      id,
      label,
      suffix: formatDueDate(date),
      onClick: () => onChange(date),
    })),
    {
      id: 'choose',
      label: 'Choose date',
      icon: <LuCalendarDays />,
      onClick: () => setPicking(true),
    },
  ];

  if (value) {
    items.push({
      id: 'clear',
      label: 'Remove due date',
      onClick: () => onChange(undefined),
    });
  }

  if (onRepeat && !repeat && !choosingRepeat) {
    items.push({
      id: 'repeat',
      label: 'Repeat…',
      icon: <LuRepeat2 />,
      suffix: <LuChevronRight aria-hidden />,
      keepOpen: true,
      onClick: () => setChoosingRepeat(true),
    });
  }

  const choices: DropdownItem[] = [];

  if (onRepeat && choosingDay) {
    const rule = choosingDay;
    const current = repeat === rule;
    choices.push(
      {
        id: 'repeat-' + rule,
        label: frequencyLabel(rule),
        icon: <LuChevronLeft />,
        keepOpen: true,
        onClick: () => setChoosingDay(undefined),
      },
      {
        id: 'repeat-last',
        label: frequencyLabel(rule, 'last'),
        suffix: current && last && <DayOption>✓</DayOption>,
        onClick: () => onRepeat(rule, undefined, 'last'),
      },
      {
        id: 'day-heading',
        header: true,
        disabled: true,
        label: rule === 'weekly' ? 'Day of week' : 'First due date',
        onClick: () => undefined,
      },
      {
        id: 'repeat-any',
        label: 'Any day',
        suffix: (
          <DayOption>
            {current && !last && !repeatOn
              ? '✓'
              : formatDueDate(periodEnd(rule, today))}
          </DayOption>
        ),
        onClick: () => onRepeat(rule),
      },
    );

    if (rule === 'weekly') {
      const selected = current && repeatOn && calendarDateToLocalDate(repeatOn);

      for (const { day, date, label } of weekdayChoices(today, locale)) {
        const active = selected && (selected.getDay() || 7) === day;
        choices.push({
          id: 'repeat-on-' + day,
          label,
          suffix: <DayOption>{active ? '✓' : formatDueDate(date)}</DayOption>,
          onClick: () => onRepeat(rule, active ? repeatOn : date),
        });
      }
    } else {
      choices.push({
        id: 'repeat-date',
        label: 'Choose date',
        icon: <LuCalendarDays />,
        suffix: current && repeatOn ? dueLabel : undefined,
        onClick: () => setPicking(rule),
      });
    }
  } else if (onRepeat && (repeat || choosingRepeat)) {
    if (!repeat) {
      choices.push({
        // Keep the focused menu item mounted when switching between menus.
        id: 'repeat',
        label: 'Back to dates',
        icon: <LuChevronLeft />,
        keepOpen: true,
        onClick: () => setChoosingRepeat(false),
      });
    }

    choices.push({
      id: 'repeat-heading',
      header: true,
      disabled: true,
      label: 'Repeat interval',
      onClick: () => undefined,
    });

    for (const rule of frequencies) {
      const current = repeat === rule;
      const hasOptions = rule !== 'daily';
      choices.push({
        id: 'repeat-' + rule,
        label: frequencyLabel(rule),
        suffix: (
          <>
            {current && (weekday ?? (repeatOn ? dueLabel : '✓'))}
            {hasOptions && <LuChevronRight aria-hidden />}
          </>
        ),
        keepOpen: hasOptions,
        onClick: () => (hasOptions ? setChoosingDay(rule) : onRepeat(rule)),
      });
    }

    if (repeat)
      choices.push({
        id: 'repeat-stop',
        label: 'Stop repeating',
        onClick: () => onRepeat(undefined),
      });
  }

  return (
    <DropdownMenu
      Trigger={Trigger}
      items={choices.length ? choices : items}
      searchable={false}
      bindActive={active => {
        if (!active) {
          setChoosingRepeat(false);
          setChoosingDay(undefined);
        }
      }}
    />
  );
}

export function TaskDateInput({
  min,
  value,
  onChange,
  onClose,
}: {
  min?: string;
  value?: string;
  onChange: (date: string) => void;
  onClose: () => void;
}) {
  const input = useRef<HTMLInputElement>(null);
  useEffect(() => {
    input.current?.focus();

    try {
      input.current?.showPicker?.();
    } catch {
      // The visible date input also works without a system picker.
    }
  }, []);

  return (
    <DateInput
      ref={input}
      type='date'
      min={min}
      aria-label={min ? 'First due date' : 'Due date'}
      defaultValue={value}
      onBlur={onClose}
      onKeyDown={event => {
        if (event.key === 'Escape' || event.key === 'Enter') {
          event.preventDefault();
          onClose();
        }
      }}
      onChange={event => {
        if (!event.target.value || !event.target.validity.valid) return;
        onChange(event.target.value);
        onClose();
      }}
    />
  );
}

const DayOption = styled.span`
  @media (pointer: coarse) {
    display: inline-flex;
    align-items: center;
    min-height: 2rem;
  }
`;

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
