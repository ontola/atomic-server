import type { JSONValue } from '../../../value.js';
import type { JSX } from 'react';
import { DatePicker } from '@tomic/ui/components/forms/DatePicker';
import { calendarDateToLocalDate } from '@tomic/ui/helpers/dates/calendarDate';
import {
  formatDateInput,
  formatDateTimeInput,
  parseDateInput,
  parseDateTimeInput,
} from '@tomic/ui/helpers/dates/dateInput';
import type { CellContainer, DisplayCellProps, EditCellProps } from './Type.js';
import { UNPARSED, useCommittedTextValue } from './useCommittedText.js';

/** Picking and typing both update the draft so Escape can discard either. */
export function DateCellEditor({
  value,
  onChange,
  seed,
  withTime = false,
}: EditCellProps<JSONValue> & { withTime?: boolean }): JSX.Element {
  const parse = withTime ? parseDateTimeInput : parseDateInput;
  const input = useCommittedTextValue({
    value,
    onChange,
    seed,
    format: withTime ? formatDateTimeInput : formatDateInput,
    parse: text => (text.trim() === '' ? undefined : (parse(text) ?? UNPARSED)),
  });

  return (
    <DatePicker
      autoFocus
      inCell
      withTime={withTime}
      onPick={input.onTextChange}
      {...input}
    />
  );
}

function DateCellDisplay({ value }: DisplayCellProps<JSONValue>): JSX.Element {
  const date = calendarDateToLocalDate(value);

  return <>{date ? date.toLocaleDateString() : String(value ?? '')}</>;
}

export const DateCell: CellContainer<JSONValue> = {
  Edit: DateCellEditor,
  Display: DateCellDisplay,
};
