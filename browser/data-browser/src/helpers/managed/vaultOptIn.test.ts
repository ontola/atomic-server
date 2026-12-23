// @vitest-environment jsdom
// @wc-ignore-file
import { beforeEach, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({ cookie: true }));

vi.mock('./providerCookie', () => ({
  canHoldProviderCookie: () => state.cookie,
}));

import { isVaultOptedOut, setVaultOptOut } from './vaultAutoBackup';

const drive = 'did:ad:drive1';

beforeEach(() => {
  localStorage.clear();
  state.cookie = true;
});

it('backs up by itself on the service’s own site', () => {
  expect(isVaultOptedOut(drive)).toBe(false);
});

it('waits for a click on a self-hosted node', () => {
  state.cookie = false;
  expect(isVaultOptedOut(drive)).toBe(true);

  setVaultOptOut(drive, false);
  expect(isVaultOptedOut(drive)).toBe(false);
});

it('keeps a deliberate opt-out everywhere', () => {
  setVaultOptOut(drive, true);
  expect(isVaultOptedOut(drive)).toBe(true);

  state.cookie = false;
  expect(isVaultOptedOut(drive)).toBe(true);
});

it('matches aliases and scopes the choice to the agent', () => {
  setVaultOptOut(drive, true, 'did:ad:agent:one');
  expect(isVaultOptedOut('atomic:drive1', 'atomic:agent:one')).toBe(true);
  expect(isVaultOptedOut(drive, 'atomic:agent:two')).toBe(false);
  state.cookie = false;
  setVaultOptOut('atomic:drive1', false, 'atomic:agent:one');
  expect(isVaultOptedOut(drive, 'did:ad:agent:one')).toBe(false);
  expect(isVaultOptedOut(drive, 'atomic:agent:two')).toBe(true);
});

it('keeps older opt-outs without granting consent to another account', () => {
  localStorage.setItem(
    'atomic.vault.optOut',
    JSON.stringify([drive, 'in:did:ad:drive2']),
  );
  expect(isVaultOptedOut('atomic:drive1', 'atomic:agent:one')).toBe(true);
  state.cookie = false;
  expect(isVaultOptedOut('atomic:drive2', 'atomic:agent:one')).toBe(true);
});
