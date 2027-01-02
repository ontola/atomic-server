// @wc-ignore-file
import * as Sentry from '@sentry/react';

/** The tag that marks an event as feedback; its value says where it was written. */
const FEEDBACK_TAG = 'feedback';

/** As long as the SDK's own `sendFeedback` waits for an answer. */
const SEND_TIMEOUT_MS = 30_000;

/** Whether an event is something a person wrote, not something that broke. */
export function isFeedbackEvent(event: Sentry.Event | undefined): boolean {
  return event?.tags?.[FEEDBACK_TAG] !== undefined;
}

/**
 * Sends feedback and resolves with its event id once the server accepted it.
 * Rejects when it was refused, could not be sent, or was not answered in time,
 * so the form can keep the text.
 *
 * Sent as an ordinary event, not with the SDK's `sendFeedback`: GlitchTip
 * accepts a `feedback` item but makes no issue of it, so nobody would see it.
 */
export async function submitFeedback(
  message: string,
  email: string,
  source = 'sidebar',
): Promise<string> {
  const text = message.trim();
  const contactEmail = email.trim();
  const client = Sentry.getClient();

  if (!text) throw new Error('Feedback is empty');

  if (!client || !Sentry.isEnabled())
    throw new Error('Feedback reporting is unavailable');

  const eventId = Sentry.withScope(scope => {
    // Scope processors run after the SDK's own. Filling the event in here keeps
    // the InboundFilters and Dedupe integrations, which judge errors by their
    // message, from silently dropping what a person wrote.
    scope.addEventProcessor(event => {
      // This is the issue's title, which goes into an alert mail through a mail
      // service abroad. So it says where feedback was written, never what.
      event.message = `Feedback (${source})`;
      // One issue per feedback, also for the same words twice.
      event.fingerprint = [FEEDBACK_TAG, event.event_id ?? crypto.randomUUID()];
      // Only what the person typed in the form; next to the anonymous id.
      if (contactEmail) event.user = { ...event.user, email: contactEmail };

      // HttpContext adds the page URL and the referrer. Of those, only the
      // browser's name is a setup detail.
      const userAgent = event.request?.headers?.['User-Agent'];
      event.request = userAgent
        ? { headers: { 'User-Agent': userAgent } }
        : undefined;

      // Breadcrumbs hold page addresses and console lines, which can name a
      // private drive. The form promises setup details, not where someone was.
      event.breadcrumbs = undefined;

      return event;
    });

    return Sentry.captureEvent({
      level: 'info',
      // `soort` is the same on feedback from all Ontola apps.
      tags: { [FEEDBACK_TAG]: source, soort: 'feedback' },
      // The only place that holds what the person wrote.
      contexts: {
        feedback: {
          message: text,
          contact_email: contactEmail || undefined,
          source,
        },
      },
    });
  });

  return new Promise((resolve, reject) => {
    const timeout = setTimeout(() => {
      stopListening();
      reject(new Error('Feedback was not answered in time'));
    }, SEND_TIMEOUT_MS);

    const stopListening = client.on('afterSendEvent', (event, response) => {
      if (event.event_id !== eventId) return;

      clearTimeout(timeout);
      stopListening();

      const status = response?.statusCode ?? 0;

      if (status >= 200 && status < 300) resolve(eventId);
      else reject(new Error('Feedback could not be sent'));
    });
  });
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
 * the app fails (an ad blocker that blocks error reporting, for instance).
 */
export function feedbackMailto(subject: string, body: string): string {
  const text = body.trim();
  const capped =
    text.length > MAX_MAILTO_BODY
      ? `${text.slice(0, MAX_MAILTO_BODY)}\n[...]`
      : text;

  return `mailto:${FEEDBACK_EMAIL}?subject=${encodeURIComponent(subject)}&body=${encodeURIComponent(capped)}`;
}
