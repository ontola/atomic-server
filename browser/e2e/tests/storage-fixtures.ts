import { test as base, webkit } from './fixtures';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

export { expect, type Page } from './fixtures';

// WebKit's ephemeral contexts on macOS reject OPFS even though regular
// profiles support it. These tests assert persistence, so use an isolated
// regular profile rather than exercising private-browsing storage policy.
export const test: typeof base = base.extend({
  context: async (
    { browserName, context, headless, viewport, locale, timezoneId },
    use,
  ) => {
    if (browserName !== 'webkit' || process.platform !== 'darwin') {
      await use(context);

      return;
    }

    const profile = await mkdtemp(join(tmpdir(), 'atomic-webkit-storage-'));
    const persistent = await webkit.launchPersistentContext(profile, {
      headless,
      viewport,
      locale,
      timezoneId,
    });
    await persistent.addInitScript(() => {
      if (
        window !== window.top ||
        !['http:', 'https:'].includes(window.location.protocol)
      )
        return;

      localStorage.setItem('viewTransitionsEnabled', 'false');
    });

    try {
      await use(persistent);
    } finally {
      await persistent.close();
      await rm(profile, { recursive: true, force: true });
    }
  },
});
