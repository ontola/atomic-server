import { readFileSync } from 'node:fs';
import { expect, it } from 'vitest';
import { isEmbeddedVocabulary } from './store.js';

it('embeds Syncables properties and classes at distinct fixed identities', () => {
  const records = JSON.parse(
    readFileSync(
      new URL('../../../lib/defaults/vocabularies.json', import.meta.url),
      'utf8',
    ),
  );
  const byId = new Map(
    records.map((r: Record<string, unknown>) => [r['@id'], r]),
  );
  const base = 'https://atomicdata.dev/syncables/v1';

  for (const kind of ['properties', 'classes']) {
    const subject = `${base}/${kind}/syncable-observation`;
    expect(byId.has(subject), subject).toBe(true);
    expect(isEmbeddedVocabulary(subject)).toBe(true);
  }
});
