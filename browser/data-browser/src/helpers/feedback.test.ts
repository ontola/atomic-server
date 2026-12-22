import { describe, expect, it, vi } from 'vitest';
import * as Sentry from '@sentry/react';
import {
  errorFeedbackMessage,
  feedbackMailto,
  submitFeedback,
} from './feedback';
vi.mock('@sentry/react', () => ({ isEnabled: vi.fn(), sendFeedback: vi.fn() }));
describe('feedback delivery', () => {
  it('rejects disabled reporting', async () => {
    vi.mocked(Sentry.isEnabled).mockReturnValue(false);
    await expect(submitFeedback('Problem', '')).rejects.toThrow();
    expect(Sentry.sendFeedback).not.toHaveBeenCalled();
  });
  it('preserves failed delivery for retry', async () => {
    vi.mocked(Sentry.isEnabled).mockReturnValue(true);
    vi.mocked(Sentry.sendFeedback).mockRejectedValue(new Error('offline'));
    await expect(submitFeedback('Problem', '')).rejects.toThrow('offline');
  });
  it('sends supplied text without replay or a private resource URL', async () => {
    vi.mocked(Sentry.isEnabled).mockReturnValue(true);
    vi.mocked(Sentry.sendFeedback).mockResolvedValue('receipt');
    await expect(
      submitFeedback(' Problem ', ' person@example.com '),
    ).resolves.toBe('receipt');
    expect(Sentry.sendFeedback).toHaveBeenLastCalledWith(
      {
        message: 'Problem',
        email: 'person@example.com',
        url: '',
        source: 'sidebar',
      },
      { includeReplay: false },
    );
  });
  it('rejects blank feedback', async () => {
    await expect(submitFeedback(' ', '')).rejects.toThrow();
  });
  it('labels an error report separately and keeps the visible error editable', async () => {
    vi.mocked(Sentry.isEnabled).mockReturnValue(true);
    vi.mocked(Sentry.sendFeedback).mockResolvedValue('receipt');
    const message = errorFeedbackMessage(
      new Error('Drive did:ad:example is not enrolled for sync on this node.'),
    );
    expect(message).toContain('is not enrolled for sync on this node');
    expect(message).not.toContain('http');
    await submitFeedback(message, '', 'error');
    expect(Sentry.sendFeedback).toHaveBeenLastCalledWith(
      {
        message,
        email: undefined,
        url: '',
        source: 'error',
      },
      { includeReplay: false },
    );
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
