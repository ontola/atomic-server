import {
  useEffect,
  useId,
  useRef,
  useState,
  type FormEvent,
  type RefObject,
} from 'react';
import { FaComment } from 'react-icons/fa6';
import * as Sentry from '@sentry/react';
import {
  Dialog,
  DialogTitle,
  DialogContent,
  DialogActions,
  useDialog,
} from '../Dialog';
import {
  InputStyled,
  InputWrapper,
  TextAreaStyled,
} from '@tomic/ui/components/forms/InputStyles';
import { Button } from '@tomic/ui/components/Button';
import { Column } from '@tomic/ui/components/Row';
import { errorFeedbackMessage, submitFeedback } from '../../helpers/feedback';
import {
  accountAddress,
  getManagedAccountOrNull,
  hasManagedSession,
} from '../../helpers/managed/session';

interface UseFeedbackDialogOptions {
  /** Prefills the message with details of this error. */
  reportError?: Error;
  /** Receives focus again when the dialog closes. */
  triggerRef?: RefObject<HTMLElement | null>;
  /** Called once the dialog has closed. */
  onClosed?: () => void;
}

/**
 * The "Send feedback" dialog. Returns a function that opens it and the dialog
 * element, which the caller renders. Used by {@link FeedbackButton} and by the
 * sidebar account menu.
 */
export function useFeedbackDialog({
  reportError,
  triggerRef,
  onClosed,
}: UseFeedbackDialogOptions = {}) {
  const feedbackTitle = reportError ? 'Report this error' : 'Send feedback';
  const formId = useId();
  const messageId = useId();
  const emailId = useId();
  const [dialogProps, showDialog, hideDialog] = useDialog({
    triggerRef: triggerRef as RefObject<HTMLElement>,
    onCancel: onClosed,
    onSuccess: onClosed,
  });
  const [message, setMessage] = useState('');
  const [email, setEmail] = useState('');
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);
  const [sent, setSent] = useState(false);
  const enabled = Sentry.isEnabled();
  const canSend = enabled && !!message.trim() && !busy;

  // A form, so Enter in the email field and Cmd/Ctrl+Enter in the message
  // send it, and the browser checks the email address first.
  async function send(event: FormEvent) {
    event.preventDefault();
    if (!canSend) return;
    setBusy(true);
    setFailed(false);

    try {
      await submitFeedback(message, email, reportError ? 'error' : 'sidebar');
      setSent(true);
      setMessage('');
      setBusy(false);
    } catch {
      // No `finally`: the React Compiler skips components that use it.
      setFailed(true);
      setBusy(false);
    }
  }

  function open() {
    setSent(false);
    if (reportError) setMessage(errorFeedbackMessage(reportError));
    showDialog();

    // Prefill the signed-in account's address. Asked only now, when someone
    // opens the form, and only with a session, so guests send no request.
    if (!email) {
      void hasManagedSession()
        .then(signedIn => (signedIn ? getManagedAccountOrNull() : null))
        .then(account => {
          if (account) setEmail(prev => prev || accountAddress(account));
        })
        .catch(() => undefined);
    }
  }

  const dialog = (
    <Dialog {...dialogProps} hideOnboardingFeedback>
      <DialogTitle>
        <h1>{feedbackTitle}</h1>
      </DialogTitle>
      <DialogContent>
        {sent ? (
          <p role='status'>Thank you. Your feedback has been received.</p>
        ) : (
          <Column as='form' id={formId} onSubmit={send}>
            <p>
              Report a bug or suggest an improvement. Your message and optional
              email go to the Atomic team through Sentry, with technical details
              about your setup (app version, server address and status). Please
              leave out private workspace content.
            </p>
            <label htmlFor={messageId}>
              Feedback
              <InputWrapper>
                <TextAreaStyled
                  id={messageId}
                  rows={5}
                  maxLength={10000}
                  value={message}
                  onChange={event => setMessage(event.target.value)}
                  onKeyDown={event => {
                    if (
                      event.key === 'Enter' &&
                      (event.metaKey || event.ctrlKey)
                    )
                      event.currentTarget.form?.requestSubmit();
                  }}
                  disabled={busy}
                  style={{ width: '100%', boxSizing: 'border-box' }}
                />
              </InputWrapper>
            </label>
            <label htmlFor={emailId}>
              Email for a reply (optional)
              <InputWrapper>
                <InputStyled
                  id={emailId}
                  type='email'
                  autoComplete='email'
                  value={email}
                  onChange={event => setEmail(event.target.value)}
                  disabled={busy}
                />
              </InputWrapper>
            </label>
            {!enabled && (
              <p role='status'>
                Feedback reporting is unavailable on this installation. Email{' '}
                <a href='mailto:info@ontola.io'>
                  {/* @wc-ignore */ 'info@ontola.io'}
                </a>
                .
              </p>
            )}
            {failed && (
              <p role='alert'>
                Feedback could not be sent. Your text is still here. Try again
                or email{' '}
                <a href='mailto:info@ontola.io'>
                  {/* @wc-ignore */ 'info@ontola.io'}
                </a>
                .
              </p>
            )}
          </Column>
        )}
      </DialogContent>
      <DialogActions>
        <Button subtle onClick={() => hideDialog(false)} disabled={busy}>
          Close
        </Button>
        {!sent && (
          <Button
            type='submit'
            form={formId}
            disabled={!canSend}
            loading={busy ? 'Sending feedback' : undefined}
          >
            Send feedback
          </Button>
        )}
      </DialogActions>
    </Dialog>
  );

  return { open, dialog };
}

/**
 * The "Report this error" dialog for `error`, open as soon as it mounts. Used
 * by the error toast; the caller unmounts it from `onClosed`.
 */
export function ErrorReportDialog({
  error,
  onClosed,
}: {
  error: Error;
  onClosed: () => void;
}) {
  const { open, dialog } = useFeedbackDialog({ reportError: error, onClosed });
  const opened = useRef(false);

  useEffect(() => {
    if (opened.current) return;
    opened.current = true;
    open();
  });

  return dialog;
}

/** A floating "Feedback" button that opens the feedback dialog. */
export function FeedbackButton({ reportError }: { reportError?: Error }) {
  const triggerRef = useRef<HTMLButtonElement>(null);
  const { open, dialog } = useFeedbackDialog({ reportError, triggerRef });

  return (
    <>
      <Button subtle ref={triggerRef} onClick={open}>
        <FaComment aria-hidden />
        {reportError ? 'Report this error' : 'Feedback'}
      </Button>
      {dialog}
    </>
  );
}
