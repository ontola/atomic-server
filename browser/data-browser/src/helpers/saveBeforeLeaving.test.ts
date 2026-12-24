// @vitest-environment jsdom
// @wc-ignore-file
import type { Store } from '@tomic/react';
import { expect, it, vi } from 'vitest';
import { saveBeforeLeaving } from './saveBeforeLeaving';

it('saves when the page may go, and asks first only for an unstored edit (#2013)', () => {
  const flushScheduledSaves = vi.fn().mockResolvedValue(undefined);
  const hasUnstoredEdits = vi.fn().mockReturnValue(true);
  saveBeforeLeaving({
    flushScheduledSaves,
    hasUnstoredEdits,
  } as unknown as Store);

  const leave = () => {
    const event = new Event('beforeunload', { cancelable: true });
    window.dispatchEvent(event);

    return event.defaultPrevented;
  };

  expect(leave()).toBe(true);
  expect(flushScheduledSaves).toHaveBeenCalledTimes(1);

  hasUnstoredEdits.mockReturnValue(false);
  expect(leave()).toBe(false);

  window.dispatchEvent(new Event('pagehide'));
  expect(flushScheduledSaves).toHaveBeenCalledTimes(3);

  vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('hidden');
  document.dispatchEvent(new Event('visibilitychange'));
  expect(flushScheduledSaves).toHaveBeenCalledTimes(4);
});
