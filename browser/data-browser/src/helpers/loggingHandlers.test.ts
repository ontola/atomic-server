import { beforeEach, describe, expect, it, vi } from 'vitest';
import { handleErrorBugsnag, setBugsnagNotifier } from './loggingHandlers';

vi.mock('@sentry/react', () => ({ captureException: vi.fn() }));
vi.mock('../config', () => ({ isDev: () => false }));

describe('handleErrorBugsnag', () => {
  const notify = vi.fn();

  beforeEach(() => {
    vi.clearAllMocks();
    setBugsnagNotifier(undefined as never);
  });

  it('stays quiet when Bugsnag was never started', () => {
    handleErrorBugsnag(new Error('boom'));
    expect(notify).not.toHaveBeenCalled();
  });

  it('notifies once Bugsnag runs', () => {
    setBugsnagNotifier(notify);
    const error = new Error('boom');
    handleErrorBugsnag(error);
    expect(notify).toHaveBeenCalledWith(error);
  });
});
