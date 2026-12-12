import { DateCell as SharedCell } from '@tomic/table';
import {
  isString,
  JSONValue,
  urls,
  useResource,
  useString,
} from '@tomic/react';
import type { JSX } from 'react';
import { formatDate } from '@tomic/resource-ui/helpers/dates/formatDate';
import { calendarDateToLocalDate } from '@tomic/ui/helpers/dates/calendarDate';
import { CellContainer, DisplayCellProps } from './Type.js';

export const toDisplayData = (value: JSONValue, format: string) => {
  if (isString(value)) {
    const date = calendarDateToLocalDate(value);

    return date ? formatDate(format, date, false) : value;
  }
};

function DateCellDisplay({
  value,
  property,
}: DisplayCellProps<JSONValue>): JSX.Element {
  const propertyResource = useResource(property);
  const [format] = useString(
    propertyResource,
    urls.properties.constraints.dateFormat,
  );

  const displayData = toDisplayData(
    value,
    format ?? urls.instances.dateFormats.localNumeric,
  );

  return <>{displayData}</>;
}

export const DateCell: CellContainer<JSONValue> = {
  Edit: SharedCell.Edit,
  Display: DateCellDisplay,
};
