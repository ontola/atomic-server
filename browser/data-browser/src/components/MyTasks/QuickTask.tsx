import { useRef, useState } from 'react';
import { FaPlus } from 'react-icons/fa6';
import { LuCalendarDays, LuRepeat2 } from 'react-icons/lu';
import { styled } from 'styled-components';
import { useLocalStorage } from '@tomic/resource-ui/hooks/useLocalStorage';
import { Button } from '@tomic/ui/components/Button';
import { BasicSelect } from '@tomic/ui/components/forms/BasicSelect';
import {
  InputStyled,
  InputWrapper,
} from '@tomic/ui/components/forms/InputStyles';
import { frequencies, type Frequency } from '@tomic/lib';
import { frequencyLabel } from '../../helpers/tasks/routines';
import { formatDueDate } from '../../helpers/tasks/myTasks';
import { useToday } from '@tomic/ui/hooks/useToday';
import { useLocale } from '../LocaleContext';
import { dateChoices, TaskDateInput, weekdayChoices } from './TaskSchedule';

export type CreateTask = (
  title: string,
  dueDate?: string | null,
  repeat?: Frequency,
  repeatOn?: string,
) => Promise<boolean>;

/** Both entry points use the agent's relative preset. A custom date stays
 * with the draft where it was picked. */
export function useQuickTaskSchedule(me: string) {
  const today = useToday();
  const [preset, setPreset] = useLocalStorage(
    `quickTask.defaultDue.${me}`,
    'default',
  );
  const choices = dateChoices(today);
  const choice = choices.find(option => option.id === preset);
  const selected = choice?.id ?? (preset === 'none' ? 'none' : 'default');
  const defaultDue = selected === 'none' ? null : choice?.date;

  return { today, choices, selected, defaultDue, setPreset };
}

export function QuickTask({
  me,
  placeholder,
  onClose,
  onCreate,
  routinesOnly,
  repeatFilter,
}: {
  routinesOnly?: boolean;
  repeatFilter?: Frequency;
  me: string;
  placeholder: string;
  onClose: () => void;
  onCreate: CreateTask;
}): React.JSX.Element {
  const input = useRef<HTMLInputElement>(null);
  const [repeat, setRepeat] = useState<Frequency>('weekly');
  const { locale } = useLocale();
  const rule = repeatFilter ?? repeat;
  const [repeatOn, setRepeatOn] = useState<string>();
  const [title, setTitle] = useState('');
  const { today, choices, selected, defaultDue, setPreset } =
    useQuickTaskSchedule(me);
  const [custom, setCustom] = useState<string>();
  const [picking, setPicking] = useState(false);
  const due = custom ?? defaultDue;
  const [saving, setSaving] = useState(false);

  return (
    <Entry
      as='form'
      data-routine={routinesOnly || undefined}
      onSubmit={async event => {
        event.preventDefault();
        const name = title.trim();

        if (!name || saving || picking) return;

        input.current?.focus();
        setSaving(true);
        const created = routinesOnly
          ? await onCreate(name, null, rule, repeatOn)
          : await onCreate(name, due);
        setSaving(false);

        if (created && input.current) {
          setTitle('');
          setCustom(undefined);
          setRepeatOn(undefined);
          // A drive refresh can replace the input while saving the new row.
          // Preserve focus for the next task unless the user moved elsewhere.
          if (document.activeElement === document.body) input.current.focus();
        }
      }}
    >
      <FaPlus aria-hidden />
      <InputStyled
        ref={input}
        autoFocus
        onKeyDown={event => {
          if (
            event.key === 'Escape' &&
            !saving &&
            !event.nativeEvent.isComposing
          ) {
            event.preventDefault();
            event.stopPropagation();
            onClose();
          }
        }}
        aria-label={routinesOnly ? 'New routine' : 'New task'}
        placeholder={placeholder}
        autoComplete='off'
        enterKeyHint='done'
        value={title}
        readOnly={saving}
        onChange={event => setTitle(event.target.value)}
      />
      <Deadline data-schedule>
        {routinesOnly ? (
          <>
            <LuRepeat2 aria-hidden />
            <Preset
              aria-label='Repeat'
              disabled={saving || !!repeatFilter}
              value={rule}
              onChange={event => {
                const next = frequencies.find(
                  interval => interval === event.target.value,
                );
                if (next) setRepeat(next);
                setRepeatOn(undefined);
                input.current?.focus();
              }}
            >
              {frequencies.map(interval => (
                <option key={interval} value={interval}>
                  {frequencyLabel(interval)}
                </option>
              ))}
            </Preset>
            {rule === 'weekly' ? (
              <Preset
                aria-label='Day of week'
                disabled={saving}
                value={repeatOn ?? ''}
                onChange={event => setRepeatOn(event.target.value || undefined)}
              >
                <option value=''>Any day</option>
                {weekdayChoices(today, locale).map(({ label, date }) => (
                  <option key={date} value={date}>
                    {label}
                  </option>
                ))}
              </Preset>
            ) : (
              rule !== 'daily' &&
              (picking ? (
                <TaskDateInput
                  min={today}
                  value={repeatOn}
                  onChange={setRepeatOn}
                  onClose={() => setPicking(false)}
                />
              ) : (
                <Preset
                  aria-label='First due date'
                  disabled={saving}
                  value={repeatOn ? 'picked' : ''}
                  onChange={event => {
                    if (event.target.value === 'custom') setPicking(true);
                    else setRepeatOn(undefined);
                  }}
                >
                  <option value=''>Any day</option>
                  {repeatOn && (
                    <option value='picked'>{formatDueDate(repeatOn)}</option>
                  )}
                  <option value='custom'>Choose date</option>
                </Preset>
              ))
            )}
          </>
        ) : picking ? (
          <TaskDateInput
            value={due ?? undefined}
            onChange={date => {
              setCustom(date);
              input.current?.focus();
            }}
            onClose={() => setPicking(false)}
          />
        ) : (
          <>
            <LuCalendarDays aria-hidden />
            <Preset
              aria-label='Default due date'
              title={due ? formatDueDate(due) : 'Default due date'}
              disabled={saving}
              value={custom ? 'picked' : selected}
              onChange={event => {
                const next = event.target.value;

                if (next === 'custom') {
                  setPicking(true);

                  return;
                }

                setCustom(undefined);
                setPreset(next);
                input.current?.focus();
              }}
            >
              <option value='default'>Table default</option>
              <option value='none'>No date</option>
              {choices.map(({ id, label }) => (
                <option key={id} value={id}>
                  {label}
                </option>
              ))}
              {custom && (
                <option value='picked' disabled>
                  {formatDueDate(custom)}
                </option>
              )}
              <option value='custom'>Choose date</option>
            </Preset>
          </>
        )}
      </Deadline>
      <Button
        type='submit'
        disabled={!title.trim() || saving}
        loading={saving ? 'Add' : undefined}
      >
        Add
      </Button>
    </Entry>
  );
}

const Entry = styled(InputWrapper)`
  padding: 0.3rem 0.35rem 0.3rem 0.9rem;
  gap: 0.25rem;

  @container (max-width: 24rem) {
    flex-wrap: wrap;
    > input {
      flex-basis: calc(100% - 2rem);
    }
  }

  &[data-routine] {
    @container (max-width: 36rem) {
      flex-wrap: wrap;
      > input {
        flex: 1;
      }
      > [data-schedule] {
        order: 1;
        width: 100%;
        margin-inline-start: 0;
      }
    }
  }

  input {
    min-width: 0;
  }
  button:disabled:not([aria-busy]) {
    background: transparent;
    border-color: transparent;
    color: ${p => p.theme.colors.textLight};
    opacity: 1;
    box-shadow: none;
  }
`;

const Deadline = styled.div`
  position: relative;
  display: flex;
  align-items: center;
  margin-inline-start: auto;
  font-size: 0.875rem;
  flex-wrap: wrap;
  > svg {
    position: absolute;
    z-index: 1;
    left: 0.5rem;
    pointer-events: none;
  }
`;

const Preset = styled(BasicSelect)`
  flex: none;
  min-width: 0;
  border-color: transparent;
  select {
    padding-inline-start: 1.9rem;
    font: inherit;
  }
  & + & select {
    padding-inline-start: 0.4rem;
  }
  &:hover {
    border-color: ${p => p.theme.colors.bg2};
  }
`;
