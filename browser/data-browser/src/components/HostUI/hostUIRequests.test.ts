import { describe, expect, it } from 'vitest';
import { core } from '@tomic/react';
import { PLACE_AND_RIGHTS } from '@chunks/AppPage/checkAnswers.js';
import {
  NEVER_EDITABLE_PROPS,
  NON_ESSENTIAL_PROPS,
} from '@tomic/resource-ui/helpers/hiddenProperties';
import {
  parseConfirm,
  parseForm,
  parseMenu,
  parsePickFile,
  parsePickResource,
  parseSubject,
  parseToast,
  placeInFrame,
  shouldForwardKey,
} from './hostUIRequests';

const key = (change: Record<string, unknown>) => ({
  type: 'atomic.view.key' as const,
  version: 1 as const,
  key: 'k',
  code: 'KeyK',
  ctrlKey: false,
  metaKey: false,
  shiftKey: false,
  altKey: false,
  ...change,
});

describe('what an app may ask the host to draw', () => {
  it('needs a title for a confirm and bounds its text', () => {
    expect(parseConfirm({ title: 'Delete row?', danger: true })).toEqual({
      title: 'Delete row?',
      body: undefined,
      confirmLabel: undefined,
      danger: true,
    });
    expect(() => parseConfirm({})).toThrow('title is required');
    expect(parseConfirm({ title: 'Go', danger: 'yes' }).danger).toBe(false);
  });

  it('cuts a text that is too long, so an error is still seen', () => {
    const text = parseToast({ text: `Not saved: ${'x'.repeat(900)}` }).text;
    expect(text).toHaveLength(400);
    expect(text).toMatch(/^Not saved: x+…$/);
    expect(parseToast({ text: 'x'.repeat(400) }).text).not.toContain('…');

    const long = 'x'.repeat(900);
    const asked = parseConfirm({ title: long, body: long, confirmLabel: long });
    expect(asked.title).toHaveLength(80);
    expect(asked.body).toHaveLength(400);
    expect(asked.confirmLabel).toHaveLength(80);
  });

  it('knows three kinds of toast', () => {
    expect(parseToast({ text: 'Saved' })).toEqual({
      text: 'Saved',
      kind: 'info',
    });
    expect(() => parseToast({ text: 'Saved', kind: 'sudo' })).toThrow('kind');
  });

  it('takes a bounded menu with unique ids', () => {
    const menu = parseMenu({
      at: { x: 1, y: 2 },
      items: [{ id: 'a', label: 'A' }, 'divider', { id: 'b', label: 'B' }],
    });
    expect(menu.items).toEqual([
      { id: 'a', label: 'A', disabled: false },
      'divider',
      { id: 'b', label: 'B', disabled: false },
    ]);
    expect(() => parseMenu({ at: { x: 0, y: 0 }, items: [] })).toThrow(
      'non-empty',
    );
    expect(() =>
      parseMenu({
        at: { x: 0, y: 0 },
        items: [
          { id: 'a', label: 'A' },
          { id: 'a', label: 'Again' },
        ],
      }),
    ).toThrow('duplicate');
    expect(() =>
      parseMenu({
        at: { x: 0, y: 0 },
        items: Array.from({ length: 51 }, (_, i) => ({
          id: `${i}`,
          label: 'x',
        })),
      }),
    ).toThrow('at most 50');
    expect(() =>
      parseMenu({ at: { x: NaN, y: 0 }, items: [{ id: 'a', label: 'A' }] }),
    ).toThrow('at must be');
  });

  it('refuses a subject that is not one', () => {
    expect(parseSubject({ subject: 'https://example.com/a' })).toBe(
      'https://example.com/a',
    );
    expect(() => parseSubject({ subject: 'javascript:alert(1)' })).toThrow(
      'not a valid subject',
    );
  });
});

describe('pickers and forms', () => {
  it('takes an optional class to pick from', () => {
    expect(
      parsePickResource({ isA: 'https://x.dev/C', title: 'Pick' }),
    ).toEqual({ isA: 'https://x.dev/C', title: 'Pick' });
    expect(() => parsePickResource({ isA: 'not a class' })).toThrow(
      'not a valid subject',
    );
  });

  it('takes a short list of MIME types', () => {
    expect(parsePickFile({})).toEqual({});
    expect(parsePickFile({ accept: ['image/*', 'application/pdf'] })).toEqual({
      accept: ['image/*', 'application/pdf'],
    });
    expect(() => parsePickFile({ accept: ['<script>'] })).toThrow('MIME');
    expect(() =>
      parsePickFile({ accept: Array.from({ length: 21 }, () => 'a/b') }),
    ).toThrow('at most 20');
  });

  it('prefills a form only with plain values keyed by property subjects', () => {
    expect(
      parseForm({
        class: 'https://x.dev/C',
        propVals: {
          'https://x.dev/name': 'Ada',
          'https://x.dev/n': 3,
          'https://x.dev/tags': ['https://x.dev/tag'],
          'https://x.dev/none': undefined,
        },
      }),
    ).toEqual({
      classSubject: 'https://x.dev/C',
      parent: undefined,
      propVals: {
        'https://x.dev/name': 'Ada',
        'https://x.dev/n': 3,
        'https://x.dev/tags': ['https://x.dev/tag'],
      },
    });
    // What it is changed to is for the person to say.
    expect(
      parseForm({
        subject: 'https://x.dev/row',
        propVals: { 'https://x.dev/name': 'Ada' },
      }),
    ).toEqual({ subject: 'https://x.dev/row', propVals: {} });
    expect(() =>
      parseForm({
        class: 'https://x.dev/C',
        propVals: { [core.properties.write]: ['https://x.dev/agent'] },
      }),
    ).toThrow('cannot have');
    expect(() => parseForm({})).toThrow();

    // All that the form does not show, so the person sees what they save.
    for (const property of [
      ...NON_ESSENTIAL_PROPS,
      ...NEVER_EDITABLE_PROPS,
      ...PLACE_AND_RIGHTS,
    ])
      expect(
        () =>
          parseForm({
            class: 'https://x.dev/C',
            propVals: { [property]: 'x' },
          }),
        property,
      ).toThrow(`propVals cannot have ${property}`);
    expect(() =>
      parseForm({ class: 'https://x.dev/C', propVals: { name: 'Ada' } }),
    ).toThrow('not a valid subject');
    expect(() =>
      parseForm({
        class: 'https://x.dev/C',
        propVals: { 'https://x.dev/tags': ['a'] },
      }),
    ).toThrow('list of subjects');
  });
});

describe('placeInFrame', () => {
  const frame = { left: 100, top: 50, width: 400, height: 300 };

  it('moves a point in the frame onto the page', () => {
    expect(placeInFrame({ x: 10, y: 20 }, frame)).toEqual({ x: 110, y: 70 });
  });

  it('keeps the anchor over the frame, so a menu cannot open over host UI', () => {
    expect(placeInFrame({ x: -500, y: 9999 }, frame)).toEqual({
      x: 100,
      y: 350,
    });
  });
});

describe('shouldForwardKey', () => {
  it('passes Escape and modified keys up', () => {
    expect(shouldForwardKey(key({ key: 'Escape' }))).toBe(true);
    expect(shouldForwardKey(key({ ctrlKey: true }))).toBe(true);
    expect(shouldForwardKey(key({ metaKey: true, key: '/' }))).toBe(true);
  });

  it('keeps typing and text editing in the frame', () => {
    expect(shouldForwardKey(key({}))).toBe(false);
    expect(shouldForwardKey(key({ shiftKey: true }))).toBe(false);

    for (const editing of ['a', 'c', 'v', 'x', 'z', 'y', 'Z'])
      expect(shouldForwardKey(key({ metaKey: true, key: editing }))).toBe(
        false,
      );
  });
});
