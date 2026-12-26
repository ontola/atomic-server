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

it('refuses ambiguous app subjects and isolates note query syntax', () => {
  const location = new URL(
    'https://atomic.example/app/show?subject=atomic%3Aone&subject=atomic%3Aone&note=private',
  );
  expect(appLaunchInfo('atomic:one', location).query).toEqual({});
  expect(() => appNoteRoute('atomic:one', location, 'note')).toThrow('route');
  location.searchParams.set('subject', 'atomic:one');
  location.searchParams.append('note', 'another');
  expect(appLaunchInfo('atomic:one', location).query).toEqual({});
  const note = 'x&subject=atomic:two#fragment';
  const linked = appNoteRoute('atomic:one', location, note);
  expect(linked.searchParams.getAll('subject')).toEqual(['atomic:one']);
  expect(linked.searchParams.getAll('note')).toEqual([note]);
  expect(linked.hash).toBe('');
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

  it('gives back what is no text as it was', () => {
    const storage = browserStorage();
    const kept = {
      work: 30,
      sound: false,
      rounds: [8, 'x'],
      ui: { big: true },
    };
    for (const [key, value] of Object.entries(kept))
      appPreferences(storage, 'app', 'alice').set(key, value);
    expect(appPreferences(storage, 'app', 'alice').all()).toEqual(kept);
  });

  it('preserves accepted values if a write exceeds the allowance', () => {
    const preferences = appPreferences(browserStorage(), 'app', 'alice');
    preferences.set('__proto__', 'ordinary text');
    expect(Object.getPrototypeOf(preferences.all())).toBe(Object.prototype);
    expect(Object.hasOwn(preferences.all(), '__proto__')).toBe(true);
    expect(() => preferences.set('mode', 'x'.repeat(16_385))).toThrow('value');
    expect(preferences.all()).not.toHaveProperty('mode');
  });

  it('refuses a 65th entry without changing the saved preferences', () => {
    const preferences = appPreferences(browserStorage(), 'app', 'alice');

    for (let i = 0; i < 64; i++) preferences.set(`key-${i}`, 'value');

    const accepted = preferences.all();
    expect(() => preferences.set('one-too-many', 'value')).toThrow('allowance');
    expect(preferences.all()).toEqual(accepted);
    preferences.set('key-0', null);
    preferences.set('replacement', 'value');
    expect(Object.keys(preferences.all())).toHaveLength(64);
  });

  it('bounds total serialized preferences and preserves them after refusal', () => {
    const preferences = appPreferences(browserStorage(), 'app', 'alice');

    for (let i = 0; i < 3; i++) preferences.set(`key-${i}`, 'x'.repeat(16_384));

    const accepted = preferences.all();
    expect(() => preferences.set('fourth', 'x'.repeat(16_384))).toThrow(
      'allowance',
    );
    expect(preferences.all()).toEqual(accepted);
    expect(() => preferences.set('', 'value')).toThrow('key');
    expect(() => preferences.set('x'.repeat(129), 'value')).toThrow('key');
    expect(() => preferences.set('invalid', undefined)).toThrow(
      /value: it takes text, a number, .* This was undefined/,
    );
    expect(() => preferences.set('long', ['x'.repeat(16_384)])).toThrow(
      'at most 16384 characters',
    );
    expect(preferences.all()).toEqual(accepted);
  });

  it('reports a storage failure without claiming the preference was saved', () => {
    const storage = browserStorage();
    const preferences = appPreferences(
      {
        ...storage,
        setItem: () => {
          throw new Error('Storage quota reached');
        },
      },
      'app',
      'alice',
    );
    expect(() => preferences.set('mode', 'compact')).toThrow(
      'Storage quota reached',
    );
    expect(preferences.all()).toEqual({});
  });
});
