import { expect, it } from 'vitest';
import { launcherIsStale } from './LauncherBridge';

it('is stale only when main stored a different agent or server', () => {
  const now = { server: 'http://a', agent: 'did:ad:agent:1' };

  expect(launcherIsStale(now, { ...now })).toBe(false);
  expect(launcherIsStale(now, {})).toBe(false);
  expect(launcherIsStale(now, { server: 'http://b' })).toBe(true);
  expect(launcherIsStale(now, { agent: 'did:ad:agent:2' })).toBe(true);
});
