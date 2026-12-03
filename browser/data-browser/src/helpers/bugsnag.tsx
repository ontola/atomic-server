import React from 'react';
import Bugsnag from '@bugsnag/js';
import BugsnagPluginReact, {
  BugsnagErrorBoundary,
} from '@bugsnag/plugin-react';
import { isDev } from '../config';
import { setBugsnagNotifier } from './loggingHandlers';

/**
 * Starts Bugsnag and returns its React error boundary. Lives apart from
 * `loggingHandlers` so the SDK is only loaded when an API key is configured.
 */
export function initBugsnag(apiKey: string): BugsnagErrorBoundary {
  Bugsnag.start({
    apiKey,
    plugins: [new BugsnagPluginReact()],
    releaseStage: isDev() ? 'development' : 'production',
    enabledReleaseStages: ['production'],
    autoDetectErrors: !isDev(),
  });
  setBugsnagNotifier(e => Bugsnag.notify(e));

  const plugin = Bugsnag.getPlugin('react')!;

  return plugin.createErrorBoundary(
    React as unknown as Parameters<typeof plugin.createErrorBoundary>[0],
  );
}
