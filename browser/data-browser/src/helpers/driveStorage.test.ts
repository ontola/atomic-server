// @vitest-environment jsdom
import { expect, it, vi } from 'vitest';
import { driveStorage } from './driveStorage';

it('follows changes and clears from other tabs only while subscribed', () => {
  const select = vi.fn();
  const off = driveStorage.subscribe(select);
  const send = (key: string | null, storageArea = localStorage) =>
    window.dispatchEvent(new StorageEvent('storage', { key, storageArea }));

  driveStorage.set('atomic:team');
  send('drive', sessionStorage);
  send('theme');
  expect(select).not.toHaveBeenCalled();
  send('drive');
  localStorage.clear();
  send(null);
  off();
  send('drive');
  expect(select.mock.calls).toEqual([['atomic:team'], ['']]);
});
