import { InputDate } from './InputDate.js';
import type { InputProps } from './ResourceField.js';

export function InputTimestamp(props: InputProps): React.JSX.Element {
  return <InputDate {...props} withTime />;
}
