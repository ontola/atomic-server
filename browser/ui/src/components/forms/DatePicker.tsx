import { useRef, useState, type InputHTMLAttributes } from 'react';
import { FaRegCalendarDays } from 'react-icons/fa6';
import { css, styled } from 'styled-components';
import { dateInputPlaceholder } from '../../helpers/dates/dateInput.js';
import { uiTheme } from '../../theme.js';
import { IconButton } from '../IconButton/IconButton.js';
import { Popover, PopoverTrigger } from '../Popover.js';
import { CalendarPanel } from './CalendarPanel.js';
import { InputStyled, InputWrapper } from './InputStyles.js';

interface DatePickerProps extends Omit<
  InputHTMLAttributes<HTMLInputElement>,
  'type' | 'value' | 'onChange' | 'onBlur'
> {
  value: string;
  onTextChange: (text: string) => void;
  onPick: (text: string) => void;
  onBlur?: () => void;
  withTime?: boolean;
  invalid?: boolean;
  inCell?: boolean;
}

/** One text draft, whether entered by keyboard or chosen from the calendar.
 * The caller owns validation and decides when to persist the draft. */
export function DatePicker({
  value,
  onTextChange,
  onPick,
  onBlur,
  withTime = false,
  inCell,
  invalid,
  disabled,
  readOnly,
  onKeyDown,
  ...props
}: DatePickerProps) {
  const [open, setOpen] = useState(false);
  const input = useRef<HTMLInputElement>(null);
  const outside = useRef(false);

  return (
    <Field
      $invalid={invalid}
      $inCell={inCell}
      onBlur={event => {
        if (!open && !event.currentTarget.contains(event.relatedTarget))
          onBlur?.();
      }}
    >
      <InputStyled
        ref={input}
        type='text'
        inputMode={withTime ? 'text' : 'numeric'}
        placeholder={dateInputPlaceholder() + (withTime ? ' hh:mm' : '')}
        autoComplete='off'
        aria-invalid={invalid || undefined}
        aria-keyshortcuts={/* @wc-ignore */ 'Alt+ArrowDown'}
        disabled={disabled}
        readOnly={readOnly}
        value={value}
        onChange={event => onTextChange(event.target.value)}
        onKeyDown={event => {
          if (
            !readOnly &&
            event.altKey &&
            event.key === 'ArrowDown' &&
            !event.nativeEvent.isComposing
          ) {
            event.preventDefault();
            event.stopPropagation();
            setOpen(true);

            return;
          }

          onKeyDown?.(event);
        }}
        {...props}
      />
      <CalendarPopover
        aria-label={withTime ? 'Choose date and time' : 'Choose date'}
        noArrow
        open={open}
        onOpenChange={setOpen}
        onOpenAutoFocus={event => {
          event.preventDefault();
          outside.current = false;
          (event.target as HTMLElement)
            .querySelector<HTMLElement>('[data-date][tabindex="0"]')
            ?.focus();
        }}
        onInteractOutside={event => {
          outside.current = !input.current?.parentElement?.contains(
            event.target as Node,
          );
        }}
        onCloseAutoFocus={event => {
          event.preventDefault();

          if (outside.current) {
            onBlur?.();
          } else {
            input.current?.focus({ preventScroll: true });
          }
        }}
        Trigger={
          <PopoverTrigger asChild>
            <IconButton
              type='button'
              aria-label='Open calendar'
              title='Open calendar (Alt+↓)'
              disabled={disabled || readOnly}
              tabIndex={inCell ? -1 : undefined}
              onMouseDown={event => event.preventDefault()}
            >
              <FaRegCalendarDays />
            </IconButton>
          </PopoverTrigger>
        }
      >
        <CalendarPanel
          value={value}
          withTime={withTime}
          onPick={text => {
            onPick(text);
            setOpen(false);
          }}
        />
      </CalendarPopover>
    </Field>
  );
}

const Field = styled(InputWrapper)<{ $inCell?: boolean }>`
  min-width: 0;
  input {
    min-width: 0;
  }
  button {
    flex-shrink: 0;
  }
  ${p =>
    p.$inCell &&
    css`
      position: absolute;
      inset: 0;
      border-radius: 0;
      && {
        border: none;
      }
      input {
        height: 100%;
        padding-inline: var(--table-inner-padding);
      }
      &:has(input[aria-invalid='true']) {
        box-shadow: inset 0 -2px ${uiTheme(p.theme).colors.alert};
        input {
          background: transparent;
        }
      }
    `}
`;

const CalendarPopover = styled(Popover)`
  width: min(19rem, calc(100vw - 20px));
  max-height: var(--radix-popover-content-available-height);
  overflow: auto;
  overscroll-behavior: contain;
  color: ${p => uiTheme(p.theme).colors.text};
  background: ${p => uiTheme(p.theme).colors.bg};
`;
