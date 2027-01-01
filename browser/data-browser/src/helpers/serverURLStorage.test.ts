import { describe, it, expect, beforeEach, vi } from 'vitest';

/**
 * This package's tests run in plain node, so there is no `localStorage` to
 * clear. A map is enough: the module under test only reads and writes strings.
 * Installed before the import below, which touches storage at module scope.
 */
class MemoryStorage {
  private data = new Map<string, string>();

  getItem(key: string): string | null {
    return this.data.get(key) ?? null;
  }

  setItem(key: string, value: string): void {
    this.data.set(key, value);
  }

  removeItem(key: string): void {
    this.data.delete(key);
  }

  clear(): void {
    this.data.clear();
  }
}

(globalThis as unknown as { localStorage: MemoryStorage }).localStorage =
  new MemoryStorage();

const { serverURLStorage } = await import('./serverURLStorage');

/**
 * Which write wins on the next launch.
 *
 * A stored server used to be a single fact. It was written both by choosing a
 * server and by merely opening a drive whose subject is an http(s) URL — and
 * the second kind pinned a public server that a device with its own node then
 * booted against every launch. These assert the two are told apart.
 */
describe('serverURLStorage explicit marking', () => {
  beforeEach(() => {
    localStorage.clear();
  });

  it('a chosen server is marked as chosen', () => {
    serverURLStorage.set('https://example.com', true);

    expect(serverURLStorage.get()).toBe('https://example.com');
    expect(serverURLStorage.wasExplicitlyChosen()).toBe(true);
  });

  it('a drive-derived server is stored but not chosen', () => {
    serverURLStorage.set('https://atomicdata.dev');

    expect(serverURLStorage.get()).toBe('https://atomicdata.dev');
    expect(serverURLStorage.wasExplicitlyChosen()).toBe(false);
  });

  it('a later drive-derived server retires the earlier choice', () => {
    serverURLStorage.set('https://chosen.example', true);
    // Opening a foreign drive moves the app; the old marker must not keep
    // vouching for a server we have left.
    serverURLStorage.set('https://atomicdata.dev');

    expect(serverURLStorage.wasExplicitlyChosen()).toBe(false);
  });

  it('a marker for a different server does not vouch for this one', () => {
    serverURLStorage.set('https://chosen.example', true);
    // Simulate storage written by an older build: the URL moved on, the
    // marker did not.
    localStorage.setItem('serverUrl', JSON.stringify('https://atomicdata.dev'));

    expect(serverURLStorage.wasExplicitlyChosen()).toBe(false);
  });

  it('storage written before the distinction existed counts as not chosen', () => {
    // Exactly the state that stranded the desktop app: a URL, no marker.
    localStorage.setItem('serverUrl', JSON.stringify('https://atomicdata.dev'));

    expect(serverURLStorage.get()).toBe('https://atomicdata.dev');
    expect(serverURLStorage.wasExplicitlyChosen()).toBe(false);
  });
});

/**
 * 0.41.4 stored the account's cloud node as a chosen server on the desktop
 * app: the sign-in check repointed the app to the node hosting the current
 * drive through the "chosen" route. The desktop app then read every drive
 * from that node, including ones only its own node holds. A cloud node of the
 * account service never outranks the node running beside the app.
 */
describe('serverURLStorage.chosenOverEmbeddedNode', () => {
  beforeEach(() => {
    localStorage.clear();
  });

  it('heals a cloud node stored as chosen', () => {
    serverURLStorage.set('https://node1.atomic.place', true);

    expect(serverURLStorage.chosenOverEmbeddedNode()).toBeUndefined();
  });

  it('keeps a server the person chose themselves', () => {
    serverURLStorage.set('https://data.example.com', true);

    expect(serverURLStorage.chosenOverEmbeddedNode()).toBe(
      'https://data.example.com',
    );
  });

  it('ignores a server that was not chosen', () => {
    serverURLStorage.set('https://data.example.com');

    expect(serverURLStorage.chosenOverEmbeddedNode()).toBeUndefined();
  });
  it('ignores another node on this machine, but only in development', () => {
    serverURLStorage.set('http://localhost:9883', true);
    expect(serverURLStorage.chosenOverEmbeddedNode()).toBe(
      'http://localhost:9883',
    );

    vi.stubEnv('MODE', 'development');

    try {
      expect(serverURLStorage.chosenOverEmbeddedNode()).toBeUndefined();
    } finally {
      vi.unstubAllEnvs();
    }
  });
});

describe('the server from before one drive moved the app', () => {
  it('is forgotten for the server the person signs in on', () => {
    serverURLStorage.setBefore('https://b.example', 'https://a.example');
    serverURLStorage.setBefore('https://c.example', 'https://a.example');
    serverURLStorage.forgetBefore('https://b.example');
    expect(serverURLStorage.getBefore('https://b.example')).toBeUndefined();
    expect(serverURLStorage.getBefore('https://c.example')).toBe(
      'https://a.example',
    );
  });
});

describe('servers a drive was not opened on', () => {
  it('are kept per person and per drive, until asked again', () => {
    serverURLStorage.decline('me', 'd', 'https://b.example');
    serverURLStorage.decline('me', 'd', 'https://c.example');
    serverURLStorage.decline('me', 'd', 'https://b.example');
    expect(serverURLStorage.getDeclined('me', 'd')).toEqual([
      'https://c.example',
      'https://b.example',
    ]);
    expect(serverURLStorage.getDeclined('you', 'd')).toEqual([]);
    expect(serverURLStorage.getDeclined('me', 'e')).toEqual([]);
    serverURLStorage.forgetDeclined('me', 'd');
    expect(serverURLStorage.getDeclined('me', 'd')).toEqual([]);
  });
});
