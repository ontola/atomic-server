import { describe, expect, it } from 'vitest';
import { appLaunchInfo, appNoteRoute } from './appLaunchInfo';
import { appPreferences } from './appPreferences';

describe('app launch info', () => {
  it('only includes allowlisted fields for this installed app on its own route', () => {
    const current = new URL(
      'https://atomic.example/app/show?subject=atomic%3Aone&url=https%3A%2F%2Fexample.com&title=Saved&token=private#private',
    );
    expect(appLaunchInfo('atomic:one', current)).toEqual({
      url: 'https://atomic.example/app/show?subject=atomic%3Aone',
      query: { url: 'https://example.com', title: 'Saved' },
    });
    expect(appLaunchInfo('atomic:two', current).query).toEqual({});
    current.pathname = '/app/settings';
    expect(appLaunchInfo('atomic:one', current).query).toEqual({});
  });

  it('omits ambiguous or overlong capture fields', () => {
    const current = new URL(
      'https://atomic.example/app/show?subject=atomic%3Aone&url=one&url=two',
    );
    current.searchParams.set('title', 'x'.repeat(513));
    current.searchParams.set('description', 'short');
    expect(appLaunchInfo('atomic:one', current).query).toEqual({
      description: 'short',
    });
  });

  it('lets an app change only its own note in the host URL', () => {
    const location = new URL(
      'https://atomic.example/app/show?subject=atomic%3Aone&title=Saved',
    );
    const linked = appNoteRoute('atomic:one', location, 'atomic:note');
    expect(appLaunchInfo('atomic:one', linked).query).toEqual({
      title: 'Saved',
      note: 'atomic:note',
    });
    expect(appNoteRoute('atomic:one', linked, null).href).toBe(location.href);
    expect(() => appNoteRoute('atomic:two', location, 'note')).toThrow('route');
    expect(() =>
      appNoteRoute('atomic:one', location, 'x'.repeat(1025)),
    ).toThrow('link');
  });
});

describe('app preferences', () => {
  function browserStorage() {
    const records = new Map<string, string>();

    return {
      getItem: (key: string) => records.get(key) ?? null,
      setItem: (key: string, value: string) => {
        records.set(key, value);
      },
      removeItem: (key: string) => {
        records.delete(key);
      },
    };
  }

  it('restores a preference only for the same installed app and account', () => {
    const storage = browserStorage();
    appPreferences(storage, 'app', 'alice').set('mode', 'dark');
    expect(appPreferences(storage, 'app', 'alice').all()).toEqual({
      mode: 'dark',
    });
    expect(appPreferences(storage, 'other-app', 'alice').all()).toEqual({});
    expect(appPreferences(storage, 'app', 'other-user').all()).toEqual({});
    appPreferences(storage, 'app', 'alice').set('mode', null);
    expect(appPreferences(storage, 'app', 'alice').all()).toEqual({});
  });

  it('preserves accepted values if a write exceeds the allowance', () => {
    const preferences = appPreferences(browserStorage(), 'app', 'alice');
    preferences.set('__proto__', 'ordinary text');
    expect(Object.getPrototypeOf(preferences.all())).toBe(Object.prototype);
    expect(Object.hasOwn(preferences.all(), '__proto__')).toBe(true);
    expect(() => preferences.set('mode', 'x'.repeat(16_385))).toThrow('value');
    expect(preferences.all()).not.toHaveProperty('mode');
  });
});
