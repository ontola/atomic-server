import { useLayoutEffect, useRef, useState, type KeyboardEvent } from 'react';
import {
  FaChevronLeft,
  FaChevronRight,
  FaAnglesLeft,
  FaAnglesRight,
  FaMinus,
  FaPlus,
} from 'react-icons/fa6';
import { styled } from 'styled-components';
import {
  calendarDateToLocalDate,
  localCalendarDate,
} from '../../helpers/dates/calendarDate.js';
import {
  addMonths,
  monthGrid,
  moveDay,
  weekStart,
} from '../../helpers/dates/calendarGrid.js';
import {
  formatDateInput,
  formatDateTimeInput,
  parseDateInput,
  parseDateTimeInput,
  stepClock,
} from '../../helpers/dates/dateInput.js';
import { uiTheme } from '../../theme.js';
import { Button } from '../Button.js';
import { IconButton } from '../IconButton/IconButton.js';
import { ErrMessage, InputStyled, InputWrapper } from './InputStyles.js';

interface CalendarPanelProps {
  value: string;
  withTime: boolean;
  onPick: (text: string) => void;
}

function inRange(date: Date) {
  return date.getFullYear() >= 1 && date.getFullYear() <= 9999;
}

export function CalendarPanel({ value, withTime, onPick }: CalendarPanelProps) {
  const [today] = useState(() => localCalendarDate());
  const [initial] = useState(() => {
    const instant = withTime ? parseDateTimeInput(value) : undefined;
    const day =
      instant === undefined
        ? parseDateInput(value)
        : localCalendarDate(new Date(instant));

    return {
      day: day ?? (withTime ? today : undefined),
      time:
        instant === undefined
          ? '00:00'
          : formatDateTimeInput(instant).slice(-5),
    };
  });
  const [selected, setSelected] = useState(initial.day);
  const [cursor, setCursor] = useState(
    () => calendarDateToLocalDate(initial.day ?? today)!,
  );
  const [time, setTime] = useState(initial.time);
  const timeField = useRef<HTMLInputElement>(null);
  const active = useRef<HTMLButtonElement>(null);
  const focusDay = useRef(false);

  const firstDay = weekStart(navigator.language);
  const weeks = monthGrid(cursor, firstDay);
  const month = cursor.toLocaleDateString(undefined, {
    month: 'long',
    year: 'numeric',
    calendar: 'gregory',
  });
  const weekday = new Intl.DateTimeFormat(undefined, { weekday: 'short' });
  const full = new Intl.DateTimeFormat(undefined, {
    dateStyle: 'full',
    calendar: 'gregory',
  });
  const timestamp =
    withTime && selected
      ? parseDateTimeInput(selected + ' ' + time)
      : undefined;
  const cursorDay = localCalendarDate(cursor);

  // Paging from the grid moves focus with the day. The header buttons keep
  // focus when paging so they can be pressed repeatedly.
  useLayoutEffect(() => {
    if (focusDay.current) {
      focusDay.current = false;
      active.current?.focus();
    }
  }, [cursor]);

  function handleDayKey(event: KeyboardEvent<HTMLButtonElement>) {
    const next = moveDay(cursor, firstDay, event.key, event.shiftKey);
    if (!next) return;
    event.preventDefault();
    if (!inRange(next)) return;
    focusDay.current = true;
    setCursor(next);
  }

  function chooseDay(day: string) {
    if (!withTime) {
      onPick(formatDateInput(day));

      return;
    }

    setSelected(day);
    setCursor(calendarDateToLocalDate(day)!);
    timeField.current?.focus();
    timeField.current?.select();
  }

  function stepTime(minutes: number) {
    setTime(stepClock(time, minutes));
  }

  const previous = addMonths(cursor, -1);
  const next = addMonths(cursor, 1);

  return (
    <Panel
      onMouseDown={event => event.stopPropagation()}
      onClick={event => event.stopPropagation()}
      onKeyDown={event => event.stopPropagation()}
    >
      <Bar>
        <IconButton
          type='button'
          title='Previous year'
          disabled={cursor.getFullYear() === 1}
          onClick={() => setCursor(addMonths(cursor, -12))}
        >
          <FaAnglesLeft />
        </IconButton>
        <IconButton
          type='button'
          title='Previous month'
          disabled={!inRange(previous)}
          onClick={() => setCursor(previous)}
        >
          <FaChevronLeft />
        </IconButton>
        <strong aria-live='polite'>{month}</strong>
        <IconButton
          type='button'
          title='Next month'
          disabled={!inRange(next)}
          onClick={() => setCursor(next)}
        >
          <FaChevronRight />
        </IconButton>
        <IconButton
          type='button'
          title='Next year'
          disabled={cursor.getFullYear() === 9999}
          onClick={() => setCursor(addMonths(cursor, 12))}
        >
          <FaAnglesRight />
        </IconButton>
      </Bar>
      <Days role='grid' aria-label={month}>
        <thead>
          <tr>
            {weeks[0].map(day => (
              <th key={day.getDay()} scope='col'>
                {weekday.format(day)}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {weeks.map(week => (
            <tr key={localCalendarDate(week[0])}>
              {week.map(day => {
                const iso = localCalendarDate(day);
                const current = iso === cursorDay;

                return (
                  <td key={iso} aria-selected={iso === selected}>
                    <button
                      type='button'
                      ref={current ? active : undefined}
                      data-date={iso}
                      data-adjacent={
                        day.getMonth() !== cursor.getMonth() || undefined
                      }
                      aria-label={full.format(day)}
                      aria-current={iso === today ? 'date' : undefined}
                      tabIndex={current ? 0 : -1}
                      disabled={!inRange(day)}
                      onKeyDown={handleDayKey}
                      onClick={() => chooseDay(iso)}
                    >
                      {day.getDate()}
                    </button>
                  </td>
                );
              })}
            </tr>
          ))}
        </tbody>
      </Days>
      {withTime && (
        <TimeBar>
          <span>Time</span>
          <IconButton
            type='button'
            title='Subtract 15 minutes'
            onClick={() => stepTime(-15)}
          >
            <FaMinus />
          </IconButton>
          <InputWrapper $invalid={timestamp === undefined}>
            <InputStyled
              ref={timeField}
              type='text'
              aria-label='Time'
              autoComplete='off'
              value={time}
              placeholder='hh:mm'
              aria-invalid={timestamp === undefined}
              onChange={event => setTime(event.target.value)}
              onKeyDown={event => {
                if (event.nativeEvent.isComposing) return;

                if (event.key === 'Enter') {
                  event.preventDefault();
                  if (timestamp !== undefined)
                    onPick(formatDateTimeInput(timestamp));
                } else if (
                  event.key === 'ArrowUp' ||
                  event.key === 'ArrowDown'
                ) {
                  event.preventDefault();
                  stepTime(event.key === 'ArrowUp' ? 15 : -15);
                }
              }}
            />
          </InputWrapper>
          <IconButton
            type='button'
            title='Add 15 minutes'
            onClick={() => stepTime(15)}
          >
            <FaPlus />
          </IconButton>
        </TimeBar>
      )}
      {withTime && timestamp === undefined && (
        <ErrMessage role='status'>Enter a valid local time (hh:mm)</ErrMessage>
      )}
      <Bar>
        <Button subtle onClick={() => chooseDay(today)}>
          Today
        </Button>
        <Button clean onClick={() => onPick('')}>
          Clear
        </Button>
        {withTime && (
          <Button
            disabled={timestamp === undefined}
            onClick={() => onPick(formatDateTimeInput(timestamp))}
          >
            Apply
          </Button>
        )}
      </Bar>
    </Panel>
  );
}

const Panel = styled.div`
  padding: 0.65rem;
  font-size: 0.92rem;
  font-variant-numeric: tabular-nums;
  text-align: start;
  button:focus-visible {
    outline: 2px solid ${p => uiTheme(p.theme).colors.main};
    outline-offset: 1px;
  }
`;

const Bar = styled.div`
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 0.3rem;
  button {
    font-size: inherit;
  }
`;

const TimeBar = styled(Bar)`
  margin-bottom: 0.6rem;
  span {
    flex: 1;
  }
  div {
    flex: 0 0 4.5rem;
  }
  input {
    min-width: 0;
    width: 100%;
    text-align: center;
  }
  input[aria-invalid='true'] {
    color: ${p => uiTheme(p.theme).colors.alert};
  }
`;

const Days = styled.table`
  width: 100%;
  margin: 0.4rem 0 0.65rem;
  table-layout: fixed;
  border-spacing: 0;
  th,
  td {
    padding: 0;
    text-align: center;
  }
  th {
    font-size: 0.8em;
    font-weight: 500;
    padding-block: 0.35rem;
    color: ${p => uiTheme(p.theme).colors.textLight};
  }
  button {
    display: inline-grid;
    place-items: center;
    width: min(2.15rem, 94%);
    height: 2.1rem;
    padding: 0;
    background: transparent;
    border: 0;
    border-radius: ${p => uiTheme(p.theme).radius};
    font: inherit;
    color: inherit;
    cursor: pointer;
  }
  button[data-adjacent] {
    color: ${p => uiTheme(p.theme).colors.textLight};
  }
  button[aria-current] {
    box-shadow: inset 0 0 0 1px ${p => uiTheme(p.theme).colors.main};
  }
  button:hover,
  button:focus {
    background: ${p => uiTheme(p.theme).colors.bg1};
  }
  button:focus {
    box-shadow: inset 0 0 0 2px ${p => uiTheme(p.theme).colors.main};
    outline: none;
  }
  td[aria-selected='true'] button:focus {
    outline: 2px solid ${p => uiTheme(p.theme).colors.main};
    outline-offset: 1px;
  }
  td[aria-selected='true'] button {
    background: ${p => uiTheme(p.theme).colors.main};
    color: white;
    font-weight: 600;
  }
`;
