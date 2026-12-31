import { describe, expect, it, vi, beforeEach } from 'vitest';

const toasted: string[] = [];
const reported: Error[] = [];

vi.mock('react-hot-toast', () => ({
  default: { error: (m: string) => toasted.push(m) },
}));
vi.mock('../helpers/loggingHandlers', () => ({
  handleErrorBugsnag: () => undefined,
  reportStoreError: (e: Error) => reported.push(e),
}));

const { errorHandler } = await import('./errorHandler');
const { RequestCancelledError, RetiredReadError, SaveQueuedError } =
  await import('@tomic/react');

beforeEach(() => {
  toasted.length = 0;
  reported.length = 0;
  vi.spyOn(console, 'error').mockImplementation(() => undefined);
});

/**
 * The error handler is wired to `window.onerror` and
 * `window.onunhandledrejection`, both of which hand over arbitrary values. It
 * used to read `.message` off them directly, so a null arrived, threw a
 * TypeError from inside the handler, and replaced the failure being reported
 * with a louder and less useful one — precisely when someone was trying to
 * find out what had gone wrong.
 */
describe('errorHandler', () => {
  it('shows the message of a real error', () => {
    errorHandler(new Error('Could not reach the server'));

    expect(toasted).toEqual(['Could not reach the server']);
  });

  it('survives a null, and still says something happened', () => {
    expect(() => errorHandler(null)).not.toThrow();

    // Not silence: the user saw a failure, so the absence of a reason is
    // itself worth saying rather than showing nothing at all.
    expect(toasted[0]).toContain('reported no reason');
  });

  it('survives a rejection that was not an Error', () => {
    // `event.reason` is whatever the rejecting code passed.
    expect(() => errorHandler('offline')).not.toThrow();
    expect(toasted[0]).toBe('offline');

    expect(() => errorHandler({ status: 500 })).not.toThrow();
    expect(toasted[1]).toBeTruthy();
  });

  it('ignores a retired read during a node switch but still reports interrupted saves and real read errors', () => {
    errorHandler(new RetiredReadError('Resource read interrupted'));
    expect(toasted).toEqual([]);
    expect(reported).toEqual([]);

    const save = new RequestCancelledError(
      'Save queue changed during delivery',
    );
    const read = new Error('Resource read interrupted');
    errorHandler(save);
    errorHandler(read);
    expect(toasted).toEqual([save.message, read.message]);
    expect(reported).toEqual([save, read]);
  });

  it('says that something is read-only, without reporting it', () => {
    const refusal = 'You can only read this, so nothing was changed.';
    errorHandler(new Error(refusal));

    expect(toasted).toEqual([refusal]);
    expect(reported).toEqual([]);
  });

  it('neither shows nor reports a save that is only queued', () => {
    // A create dialog's `onSuccess` is not awaited, so a `SaveQueuedError`
    // from one of its saves arrived here as an unhandled rejection: an error
    // toast and a Sentry event for an edit the outbox still holds and sends.
    vi.spyOn(console, 'info').mockImplementation(() => undefined);
    errorHandler(new SaveQueuedError());

    expect(toasted).toEqual([]);
    expect(reported).toEqual([]);
  });
});
