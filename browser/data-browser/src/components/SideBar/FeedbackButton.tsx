import {
  useEffect,
  useId,
  useRef,
  useState,
  type FormEvent,
  type RefObject,
} from 'react';
import { FaComment } from 'react-icons/fa6';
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
import {
  errorFeedbackMessage,
  feedbackMailto,
  submitFeedback,
} from '../../helpers/feedback';
import { isErrorReportingEnabled } from '../../helpers/sentry';
import {
  accountAddress,
  getManagedAccountOrNull,
  hasManagedSession,
} from '../../helpers/managed/session';

interface UseFeedbackDialogOptions {
  /** Prefills the message with details of this error. */
  reportError?: Error;
  /** Reports this comment, prefilled with its text and who wrote it. */
  reportComment?: string;
  /** Receives focus again when the dialog closes. */
  triggerRef?: RefObject<HTMLElement | null>;
  /** Called once the dialog has closed. */
  onClosed?: () => void;
}

/**
 * The "Send feedback" dialog. Returns a function that opens it and the dialog
 * element, which the caller renders. Used by {@link FeedbackButton} and by the
 * sidebar account menu. Offer it only when {@link isErrorReportingEnabled}.
 */
export function useFeedbackDialog({
  reportError,
  reportComment,
  triggerRef,
  onClosed,
}: UseFeedbackDialogOptions = {}) {
  const feedbackTitle = reportComment
    ? 'Report comment'
    : reportError
      ? 'Report this error'
      : 'Send feedback';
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
  const canSend = !!message.trim() && !busy;

  // A form, so Enter in the email field and Cmd/Ctrl+Enter in the message
  // send it, and the browser checks the email address first.
  async function send(event: FormEvent) {
    event.preventDefault();
    if (!canSend) return;
    setBusy(true);
    setFailed(false);

    try {
      await submitFeedback(
        message,
        email,
        reportComment ? 'content-report' : reportError ? 'error' : 'sidebar',
      );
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
    if (reportComment) setMessage(reportComment.slice(0, 10_000));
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
            {reportComment ? (
              <p>
                Tell us what is wrong with this comment. The text below and your
                optional email go to the Atomic team through Sentry, with
                technical details about your setup (app version, server address
                and status).
              </p>
            ) : (
              <p>
                Report a bug or suggest an improvement. Your message and
                optional email go to the Atomic team through Sentry, with
                technical details about your setup (app version, server address
                and status). Please leave out private workspace content.
              </p>
            )}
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
            {failed && (
              <p role='alert'>
                Feedback could not be sent from here (an ad blocker can cause
                this). Your text is still here.{' '}
                <a href={feedbackMailto(feedbackTitle, message)}>
                  Email it to {/* @wc-ignore */ 'info@ontola.io'}
                </a>{' '}
                instead.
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
 * The dialog that reports `error` or `comment`, open as soon as it mounts.
 * Used by the error toast and a comment's menu; the caller unmounts it from
 * `onClosed`.
 */
export function ReportDialog({
  error,
  comment,
  onClosed,
}: {
  error?: Error;
  comment?: string;
  onClosed: () => void;
}) {
  const { open, dialog } = useFeedbackDialog({
    reportError: error,
    reportComment: comment,
    onClosed,
  });
  const opened = useRef(false);

  useEffect(() => {
    if (opened.current) return;
    opened.current = true;
    open();
  });

  return dialog;
}

/**
 * A floating "Feedback" button that opens the feedback dialog. Renders nothing
 * on an install that cannot send feedback.
 */
export function FeedbackButton({ reportError }: { reportError?: Error }) {
  const triggerRef = useRef<HTMLButtonElement>(null);
  const { open, dialog } = useFeedbackDialog({ reportError, triggerRef });

  if (!isErrorReportingEnabled()) return null;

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
