import {
  isNumber,
  JSONValue,
  urls,
  useResource,
  useString,
} from '@tomic/react';
import { useEffect, useState, type JSX } from 'react';
import { formatDate } from '@tomic/resource-ui/helpers/dates/formatDate';
import { DateCellEditor } from '@tomic/table';
import { CellContainer, DisplayCellProps, EditCellProps } from './Type.js';
import { useOnValueChange } from '@tomic/ui/helpers/useOnValueChange';

function DateTimeCellEdit(props: EditCellProps<JSONValue>): JSX.Element {
  return <DateCellEditor {...props} withTime />;
}

const toDisplayData = (value: JSONValue, format: string, withTime: boolean) => {
  if (isNumber(value)) {
    const date = new Date(value);

    return formatDate(format, date, withTime);
  }
};

function DateTimeCellDisplay({
  value,
  property,
}: DisplayCellProps<JSONValue>): JSX.Element {
  const propertyResource = useResource(property);
  const [format] = useString(
    propertyResource,
    urls.properties.constraints.dateFormat,
  );

  const [displayData, setDisplayData] = useState(() =>
    toDisplayData(
      value,
      format ?? urls.instances.dateFormats.localNumeric,
      true,
    ),
  );

  useOnValueChange(() => {
    // Relative date formatting is handled by the interval in useEffect
    if (format === urls.instances.dateFormats.localRelative) return;

    setDisplayData(
      toDisplayData(
        value,
        format ?? urls.instances.dateFormats.localNumeric,
        true,
      ),
    );
  }, [value, format]);

  useEffect(() => {
    if (format !== urls.instances.dateFormats.localRelative) return;

    const interval = setInterval(() => {
      setDisplayData(
        toDisplayData(value, urls.instances.dateFormats.localRelative, true),
      );
    }, 1000 * 60);

    return () => clearInterval(interval);
  }, [value, format]);

  return <>{displayData}</>;
}

export const DateTimeCell: CellContainer<JSONValue> = {
  Edit: DateTimeCellEdit,
  Display: DateTimeCellDisplay,
};
