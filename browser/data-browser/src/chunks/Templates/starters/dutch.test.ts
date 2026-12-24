// @vitest-environment jsdom
import { core, dataBrowser, isAtomicIdentifier } from '@tomic/react';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import PO from 'pofile';
import { describe, expect, it, vi } from 'vitest';
import { useRealFormulaEngine } from '@tomic/table-page/TablePage/formulaEngine.testing';
import { starterTemplates } from '../catalog';
import { planTemplate, type TemplateDefinition } from '../model';
import { buildStarter } from './buildStarter.testing';

vi.mock('loro-crdt/web', () => import('loro-crdt/nodejs'));

/**
 * Tests run without the translating build step, so this looks every line of a
 * starter up in the Dutch catalog, as that step would. A line the extractor
 * skipped is not in there, and shows up as English.
 */
const dutch = new Map(
  PO.parse(
    readFileSync(
      resolve(__dirname, '../../../../../resource-ui/src/locales/nl.po'),
      'utf8',
    ),
  )
    .items.filter(item => !item.obsolete)
    .map(item => [item.msgid, item.msgstr[0]]),
);

/** The same in every language: names, and answers in the language learned. */
const NAMES = [
  'RSVP',
  'La bibliothèque',
  'Demain',
  'Bakkerij Vos',
  'Green & Co',
  'Tandartspraktijk West',
  'Noor Bakker',
  'Sam de Vries',
  'Zoë Smit',
  'Mila Jansen',
  'Daan Visser',
  'Jonas Meijer',
  'Jane Austen',
  'Jules Verne',
  'Mary Shelley',
  'H. G. Wells',
  'Monstera deliciosa',
  'Ocimum basilicum',
  'Dracaena trifasciata',
];

/** "- 400 g " before the ingredient, which is translated on its own. */
const AMOUNT = /^- \d+ (?:g |ml )?/;

/** What `@tomic/lib` calls the insides of any drive and any app. */
const INTERNAL = ['Ontology', 'Source', 'Data', 'App identities'];

function translate(starter: TemplateDefinition) {
  const missing = new Set<string>();

  const line = (text: string) => {
    const amount = text.match(AMOUNT)?.[0] ?? '';
    const words = text.slice(amount.length);
    // Keys, dates and formulas start with something else.
    if (!/^(?:\p{Lu}|# |- |\*\*|\{\{)/u.test(words)) return text;
    const found = dutch.get(words);
    if (found === undefined && !NAMES.includes(words)) missing.add(words);

    return amount + (found ?? words);
  };

  const walk = (value: unknown, key?: string): unknown => {
    if (key === 'source') return value;
    if (typeof value === 'string')
      return value.split('\n').map(line).join('\n');
    if (Array.isArray(value)) return value.map(item => walk(item));
    if (typeof value === 'object' && value !== null)
      return Object.fromEntries(
        Object.entries(value).map(([k, v]) => [k, walk(v, k)]),
      );

    return value;
  };

  // Planned first, so the words of the table templates are in it too.
  const planned = { ...starter, ...planTemplate(starter) };

  return { starter: walk(planned) as TemplateDefinition, missing };
}

describe('starters in Dutch', () => {
  it.each(starterTemplates().map(starter => [starter.id, starter] as const))(
    '%s leaves nothing in English',
    async (_, english) => {
      await useRealFormulaEngine();
      const { starter, missing } = translate(english);
      expect([...missing]).toEqual([]);

      const { store, warnings } = await buildStarter(starter);
      expect(warnings).toEqual([]);
      const leftovers = [...store.resources.values()]
        // What this drive made; the shared vocabularies have their own labels.
        .filter(resource => resource.get(core.properties.parent))
        .filter(resource => isAtomicIdentifier(resource.subject))
        .flatMap(resource => [
          resource.get(core.properties.name),
          resource.get(core.properties.description),
          resource.get(dataBrowser.properties.viewQuickAdd),
          resource.get(dataBrowser.properties.viewRowActions),
          resource.get(dataBrowser.properties.viewDerivedColumns),
        ])
        .flatMap(strings)
        .filter(text => /^\p{Lu}/u.test(text) && !INTERNAL.includes(text))
        .filter(
          text => (dutch.get(text.trim()) ?? text.trim()) !== text.trim(),
        );
      expect(leftovers).toEqual([]);
      // Dutch has no dash as punctuation.
      const text = JSON.stringify(starter.parts, (k, v) =>
        k === 'source' ? undefined : v,
      );
      expect(text).not.toMatch(/[–—]/);
    },
  );
});

function strings(value: unknown): string[] {
  if (typeof value === 'string') return [value];
  if (typeof value !== 'object' || value === null) return [];

  return Object.values(value).flatMap(strings);
}
