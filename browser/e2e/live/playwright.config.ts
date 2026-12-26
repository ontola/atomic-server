import type { PlaywrightTestConfig } from '@playwright/test';
import base from '../playwright.config';

/** The same browser and server as the e2e suite, for a run that takes long. */
const config: PlaywrightTestConfig = {
  ...base,
  testDir: '.',
  testIgnore: [],
  // One model, so one case at a time. A case that fails starts a new worker.
  workers: 1,
  fullyParallel: false,
  retries: 0,
  use: { ...base.use, trace: 'off', screenshot: 'off' },
  projects: base.projects?.map(project => ({
    ...project,
    use: {
      ...project.use,
      launchOptions: {
        ...project.use?.launchOptions,
        executablePath: process.env.CHROME || undefined,
      },
    },
  })),
};

export default config;
