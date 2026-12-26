import {
  useEffect,
  useRef,
  useState,
  type ClipboardEvent,
  type FormEvent,
  type ReactNode,
} from 'react';

/** The words of the field that takes the code from the sign-in email. */
export type EmailCodeCopy = {
  label: string;
  submit: string;
  submitting: string;
};

export const EMAIL_CODE_COPY: Record<'en' | 'nl', EmailCodeCopy> = {
  en: {
    label: 'Code from the email',
    submit: 'Sign in',
    submitting: 'Signing in',
  },
  nl: {
    label: 'Code uit de e-mail',
    submit: 'Inloggen',
    submitting: 'Bezig met inloggen',
  },
};

const CODE_LENGTH = 6;

const digitsOf = (text: string) => text.replace(/\D/g, '');

/**
 * The six digits from the sign-in email, typed where the email was asked for.
 * One field, so autofill and paste ("123 456") just work. The sixth digit
 * submits by itself; the host redeems the code and reports through `busy` and
 * `error`.
 */
export function EmailCodeForm({
  onSubmit,
  busy = false,
  error,
  copy = EMAIL_CODE_COPY.en,
  inputId = 'atomic-signin-code',
  autoFocus = false,
}: {
  /** Gets exactly six digits. */
  onSubmit: (code: string) => void;
  /** The code is being checked: nothing can be typed or sent. */
  busy?: boolean;
  /** Why the last code was refused, shown under the field. */
  error?: ReactNode;
  copy?: EmailCodeCopy;
  inputId?: string;
  autoFocus?: boolean;
}) {
  const [code, setCode] = useState('');
  const input = useRef<HTMLInputElement>(null);
  /** The code last handed to the host, so it is not sent twice. */
  const sent = useRef<string | null>(null);
  const refused = !!error && !busy;
  const errorId = `${inputId}-error`;

  // A refused code is selected, so typing the right one replaces it.
  useEffect(() => {
    if (refused) input.current?.select();
  }, [refused]);

  function send(value: string) {
    sent.current = value;
    onSubmit(value);
  }

  function change(text: string) {
    if (busy) return;

    const next = digitsOf(text).slice(0, CODE_LENGTH);

    // Changed after an error: whatever is typed now counts as a new try.
    if (error && next !== code) sent.current = null;

    setCode(next);

    if (next.length === CODE_LENGTH && next !== sent.current) send(next);
  }

  function handlePaste(event: ClipboardEvent<HTMLInputElement>) {
    // A whole code replaces what was there, wherever the cursor was.
    const pasted = digitsOf(event.clipboardData.getData('text'));

    if (busy || pasted.length !== CODE_LENGTH) return;

    event.preventDefault();
    change(pasted);
  }

  function handleSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();

    if (busy || code.length !== CODE_LENGTH) return;

    // The same code again only makes sense after an error, such as a lost
    // connection.
    if (code !== sent.current || error) send(code);
  }

  return (
    <form
      className='atomic-signin-email atomic-signin-code'
      onSubmit={handleSubmit}
      noValidate
    >
      <label htmlFor={inputId}>{copy.label}</label>
      <input
        ref={input}
        id={inputId}
        type='text'
        name='code'
        value={code}
        onChange={e => change(e.target.value)}
        onPaste={handlePaste}
        autoComplete='one-time-code'
        inputMode='numeric'
        enterKeyHint='go'
        spellCheck={false}
        readOnly={busy}
        autoFocus={autoFocus}
        aria-invalid={refused || undefined}
        aria-describedby={error ? errorId : undefined}
        data-test='email-code'
      />
      {error ? (
        <p id={errorId} className='atomic-signin-error' role='alert'>
          {error}
        </p>
      ) : null}
      <button
        type='submit'
        className='atomic-signin-submit'
        disabled={busy || code.length !== CODE_LENGTH}
      >
        {busy ? copy.submitting : copy.submit}
      </button>
    </form>
  );
}
