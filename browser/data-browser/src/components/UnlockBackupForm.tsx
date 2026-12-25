import { useState } from 'react';
import { VisuallyHidden } from '@tomic/ui/components/VisuallyHidden';
import { PasskeyMark } from '@tomic/service-ui';
import { ServiceTheme } from './ServiceTheme';
import type { UnlockMethod } from '../helpers/managed/recovery';
import { isAgentSecret } from '../helpers/verifyAgentSecret';
import { ErrorText } from '../views/getting-started/chrome';

type Props = {
  methods: UnlockMethod[];
  busy: boolean;
  reason?: string;
  error?: string;
  onUnlock: (method: UnlockMethod, input?: string) => void;
  /**
   * What the field asks for, when the caller takes something else in it than
   * the backup's own code (it then arrives as a `code` unlock).
   */
  inputLabel?: string;
  autoFocus?: boolean;
};

/**
 * The way to open an account backup: a passkey button and one field that takes
 * a recovery code, a v1 recovery password or the agent secret itself. A secret
 * is recognisable, so nobody has to pick which.
 */
export function UnlockBackupForm({
  methods,
  busy,
  reason,
  error,
  onUnlock,
  inputLabel,
  autoFocus,
}: Props) {
  const [value, setValue] = useState('');

  function submit(input: string) {
    if (!input.trim() || busy) return;

    onUnlock(
      isAgentSecret(input)
        ? 'secret'
        : methods.includes('password')
          ? 'password'
          : 'code',
      input,
    );
  }

  // The shared sign-in classes, so this sits under the account's email
  // field and buttons at the same height, width and corners.
  return (
    <ServiceTheme className='atomic-signin'>
      {reason && !error ? <ErrorText role='alert'>{reason}</ErrorText> : null}
      {methods.includes('passkey') ? (
        <button
          type='button'
          className='atomic-signin-option'
          disabled={busy}
          onClick={() => onUnlock('passkey')}
        >
          <PasskeyMark />
          <span>Use your passkey</span>
        </button>
      ) : null}
      <form
        className='atomic-signin-email'
        onSubmit={e => {
          e.preventDefault();
          submit(value);
        }}
      >
        {/* A password manager offers what it saved for a username and password
            pair. The username itself is not used to sign in. */}
        <VisuallyHidden aria-hidden>
          <input name='username' autoComplete='username' tabIndex={-1} />
        </VisuallyHidden>
        <input
          name='password'
          value={value}
          onChange={e => {
            setValue(e.target.value);
            // A secret either parses or it doesn't: sign in the moment
            // it is complete, whether typed or pasted. Not when a browser or
            // password manager filled it in: that can happen as the page
            // opens, and would sign someone back in who just signed out.
            if (
              isTyped(e.nativeEvent as InputEvent) &&
              isAgentSecret(e.target.value)
            )
              submit(e.target.value);
          }}
          // A pasted code or secret is complete: go on without a second
          // press. A wrong one just shows the error.
          onPaste={e => {
            const pasted = e.clipboardData.getData('text');

            if (pasted.trim()) {
              e.preventDefault();
              setValue(pasted);
              submit(pasted);
            }
          }}
          type='password'
          autoFocus={autoFocus}
          autoComplete='current-password'
          spellCheck={false}
          disabled={busy}
          placeholder={
            inputLabel ??
            (methods.includes('password')
              ? 'Recovery password or secret'
              : methods.includes('code')
                ? 'Recovery code or secret'
                : 'Paste your secret')
          }
          aria-label={
            inputLabel ??
            (methods.includes('password') || methods.includes('code')
              ? 'Recovery code or secret'
              : 'Agent secret')
          }
        />
        {value.trim() ? (
          <button
            type='submit'
            className='atomic-signin-submit'
            disabled={busy}
          >
            Continue
          </button>
        ) : null}
      </form>
      {error ? <ErrorText role='alert'>{error}</ErrorText> : null}
    </ServiceTheme>
  );
}

/** Autofill dispatches an event without an input type, or a replacement. */
function isTyped({ inputType }: InputEvent): boolean {
  return !!inputType && inputType !== 'insertReplacementText';
}
