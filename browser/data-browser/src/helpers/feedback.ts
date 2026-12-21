// @wc-ignore-file
import * as Sentry from '@sentry/react';

export async function submitFeedback(
  message: string,
  email: string,
  source = 'sidebar',
): Promise<string> {
  if (!message.trim()) throw new Error('Feedback is empty');
  if (!Sentry.isEnabled()) throw new Error('Feedback reporting is unavailable');

  return Sentry.sendFeedback(
    {
      message: message.trim(),
      email: email.trim() || undefined,
      url: '',
      source,
    },
    { includeReplay: false },
  );
}

/** Prefill a report without attaching a stack trace or the current resource URL. */
export function errorFeedbackMessage(error: Error): string {
  return `I encountered this error:\n${error.name}: ${error.message}`.slice(
    0,
    10_000,
  );
}

/** Where feedback goes when it cannot be sent from the app. */
const FEEDBACK_EMAIL = 'info@ontola.io';

/** Longer bodies make mailto links that some mail clients refuse. */
const MAX_MAILTO_BODY = 1800;

/**
 * A mailto link with the unsent feedback filled in, for when sending through
 * Sentry fails (an ad blocker that blocks sentry.io, for instance).
 */
export function feedbackMailto(subject: string, body: string): string {
  const text = body.trim();
  const capped =
    text.length > MAX_MAILTO_BODY
      ? `${text.slice(0, MAX_MAILTO_BODY)}\n[...]`
      : text;

  return `mailto:${FEEDBACK_EMAIL}?subject=${encodeURIComponent(subject)}&body=${encodeURIComponent(capped)}`;
}
