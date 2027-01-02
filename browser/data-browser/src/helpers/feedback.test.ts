// @vitest-environment jsdom
// @wc-ignore-file
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as Sentry from '@sentry/react';
import type { Store } from '@tomic/react';
import {
  errorFeedbackMessage,
  feedbackMailto,
  submitFeedback,
} from './feedback';
import { addDiagnosticsToSentryEvents } from './feedbackDiagnostics';
import { scrubbingOptions } from './sentryScrub';

/** What the fake server received: [item header, payload] of every event item. */
let received: [{ type: string }, Sentry.Event][] = [];
let answer: () => Promise<{ statusCode: number }>;

/** The real SDK with its default integrations; only the network is fake. */
function startSdk() {
  Sentry.init({
    dsn: 'https://public@example.com/123',
    sendDefaultPii: false,
    ...scrubbingOptions,
    transport: options =>
      Sentry.createTransport(options, request => {
        const [, ...lines] = String(request.body).split('\n');

        for (let i = 0; i + 1 < lines.length; i += 2) {
          const header = JSON.parse(lines[i]);

          if (header.type !== 'session')
            received.push([header, JSON.parse(lines[i + 1])]);
        }

        return answer();
      }),
  });
}

const last = () => received[received.length - 1][1];

describe('feedback delivery', () => {
  beforeEach(() => {
    received = [];
    answer = async () => ({ statusCode: 200 });
    window.history.replaceState(null, '', '/app/show?subject=private-page');
    startSdk();
  });

  afterEach(async () => {
    vi.useRealTimers();
    Sentry.getGlobalScope().clear();
    Sentry.getIsolationScope().clear();
    Sentry.getCurrentScope().clear();
    // A request the test never answers must not hold this up.
    await Sentry.close(100);
  });

  it('rejects disabled reporting', async () => {
    Sentry.getClient()!.getOptions().enabled = false;
    await expect(submitFeedback('Problem', '')).rejects.toThrow('unavailable');
    expect(received).toHaveLength(0);
  });

  it('rejects blank feedback', async () => {
    await expect(submitFeedback(' ', '')).rejects.toThrow('empty');
    expect(received).toHaveLength(0);
  });

  it('sends an ordinary event with the text, the email and the source', async () => {
    const id = await submitFeedback(' Problem ', ' person@example.com ');

    expect(received).toHaveLength(1);
    expect(received[0][0].type).toBe('event');
    expect(last()).toMatchObject({
      event_id: id,
      level: 'info',
      message: 'Feedback (sidebar)',
      user: { email: 'person@example.com' },
      fingerprint: ['feedback', id],
      tags: { feedback: 'sidebar', soort: 'feedback' },
      contexts: {
        feedback: {
          message: 'Problem',
          contact_email: 'person@example.com',
          source: 'sidebar',
        },
      },
    });
    expect(last().type).toBeUndefined();
    expect(last().exception).toBeUndefined();
  });

  it('leaves out the email when none was given', async () => {
    await submitFeedback('Problem', ' ');
    expect(last().contexts!.feedback).toEqual({
      message: 'Problem',
      source: 'sidebar',
    });
    expect(last().user?.email).toBeUndefined();
  });

  it('sends the browser but not the page URL or the referrer', async () => {
    vi.spyOn(document, 'referrer', 'get').mockReturnValue(
      'https://example.com/private-referrer',
    );
    await submitFeedback('Problem', '');
    expect(last().request).toEqual({
      headers: { 'User-Agent': navigator.userAgent },
    });
    expect(JSON.stringify(last())).not.toMatch(/private-(page|referrer)/);
  });

  it('leaves out the trail of pages and console lines', async () => {
    Sentry.addBreadcrumb({
      category: 'navigation',
      data: { to: '/app/show?subject=atomic:private-drive' },
    });
    await submitFeedback('Problem', '');
    expect(last().breadcrumbs).toBeUndefined();
    expect(JSON.stringify(last())).not.toContain('private-drive');
  });

  it('carries the setup tags', async () => {
    addDiagnosticsToSentryEvents({
      getSyncStatus: () => ({
        serverUrl: 'https://node.example/drive/x',
        serverConnected: true,
        blockedCount: 0,
      }),
      getDefaultWebSocket: () => undefined,
      outbox: { pending: () => [] },
    } as unknown as Store);
    vi.stubGlobal('__APP_VERSION__', 'test');
    vi.stubGlobal('__GIT_COMMIT__', 'abc123');
    await submitFeedback('Problem', '', 'ai-chat');
    vi.unstubAllGlobals();
    expect(last().tags).toMatchObject({
      feedback: 'ai-chat',
      server: 'https://node.example',
      connected: true,
    });
  });

  it('keeps a long text and an address whole', async () => {
    const text = `Mail a+b@example.com or see /docs?page=2\n${'x'.repeat(20_000)}`;
    await submitFeedback(text, 'a+b@example.com');
    expect(last().contexts!.feedback).toMatchObject({
      message: text,
      contact_email: 'a+b@example.com',
    });
  });

  it('sends the same words twice as two issues', async () => {
    await submitFeedback('Problem', '');
    await submitFeedback('Problem', '');
    expect(received).toHaveLength(2);
    expect(received[0][1].fingerprint).not.toEqual(received[1][1].fingerprint);
  });

  it('sends a report about an error the SDK itself ignores', async () => {
    await submitFeedback("Can't find variable: gmo", '', 'error');
    expect(last().message).toBe('Feedback (error)');
    expect(last().contexts!.feedback!.message).toBe("Can't find variable: gmo");
  });

  it('does not add the text to later error reports', async () => {
    await submitFeedback('Something personal', '');
    Sentry.captureMessage('Something broke');
    await Sentry.flush(1000);
    expect(last().message).toBe('Something broke');
    expect(JSON.stringify(last())).not.toContain('personal');
  });

  it.each([400, 403, 429, 500])('rejects a %i', async statusCode => {
    answer = async () => ({ statusCode });
    await expect(submitFeedback('Problem', '')).rejects.toThrow(
      'could not be sent',
    );
  });

  it('rejects when the network fails, and a retry can succeed', async () => {
    answer = () => Promise.reject(new Error('offline'));
    await expect(submitFeedback('Problem', '')).rejects.toThrow(
      'could not be sent',
    );
    answer = async () => ({ statusCode: 200 });
    await expect(submitFeedback('Problem', '')).resolves.toBeTruthy();
  });

  it('waits for the answer and gives up after a while', async () => {
    vi.useFakeTimers();
    answer = () => new Promise(() => {});
    const settled = vi.fn();
    const sending = submitFeedback('Problem', '');
    sending.then(settled, settled);
    await vi.advanceTimersByTimeAsync(29_000);
    expect(received).toHaveLength(1);
    expect(settled).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(2000);
    await expect(sending).rejects.toThrow('not answered in time');
  });

  it('labels an error report separately and keeps the visible error editable', async () => {
    const message = errorFeedbackMessage(
      new Error('Drive did:ad:example is not enrolled for sync on this node.'),
    );
    expect(message).toContain('is not enrolled for sync on this node');
    expect(message).not.toContain('http');
    await submitFeedback(message, '', 'error');
    expect(last().contexts!.feedback!.message).toBe(message);
    expect(last().message).toBe('Feedback (error)');
    expect(last().tags).toMatchObject({ feedback: 'error' });
  });
});

describe('feedbackMailto', () => {
  const bodyOf = (href: string) =>
    new URLSearchParams(href.slice(href.indexOf('?') + 1)).get('body')!;

  it('caps the body so the link stays usable', () => {
    const body = bodyOf(feedbackMailto('Report this error', 'x'.repeat(5000)));
    expect(body.length).toBeLessThan(1900);
    expect(body.endsWith('[...]')).toBe(true);
  });

  it('keeps a short body as written', () => {
    expect(bodyOf(feedbackMailto('Send feedback', ' a+b?c=d\n'))).toBe(
      'a+b?c=d',
    );
  });
});
