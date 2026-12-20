#!/usr/bin/env node
// Regenerates server/vocabularies/syncables-v1.json from a reviewed
// atomic-plugins checkout. Never edit the output by hand; the terms are
// generated in atomic-plugins (ontology/syncables/v1, see its
// ontology-kit/README.md) and this file only concatenates them.
//
//   node scripts/refresh-syncables-vocabulary.mjs /path/to/atomic-plugins
//
// The output is one JSON-AD array: every Ontology document listed in
// core/index.json and index.json, in index order (each holds its Ontology, Class and Properties).
// The separate `classes/<resource>` files must equal the Class in that array,
// so they are checked, not copied. The checkout's commit is written to
// syncables-v1.pin next to it.
import { execFileSync } from 'node:child_process';
import { readFile, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { deepStrictEqual, match, ok, strictEqual } from 'node:assert';

const checkout = process.argv[2];
ok(checkout, 'usage: refresh-syncables-vocabulary.mjs <atomic-plugins checkout>');
const root = resolve(checkout, 'ontology/syncables/v1');
const base = 'https://atomicdata.dev/syncables/v1/';
const output = new URL('../server/vocabularies/', import.meta.url);
const read = async path =>
  JSON.parse(await readFile(resolve(root, path), 'utf8'));

const rows = [];
const seen = new Set();
// The core terms (Platform, Principal, Collection, platform-id, the
// syncable-* metadata) are indexed apart, in core/index.json, because the
// published index.json is immutable. Read them as the platform `core`.
const platforms = [
  ['core', await read('core/index.json')],
  ...Object.entries(await read('index.json')),
];
for (const [platform, resources] of platforms) {
  match(platform, /^[a-z0-9-]+$/);
  for (const [name, entry] of Object.entries(resources)) {
    ok(entry.ontology.startsWith(base), entry.ontology);
    ok(entry.class.startsWith(base), entry.class);
    const path = entry.ontology.slice(base.length);
    match(path, new RegExp('^' + platform + '/[a-z0-9-]+$'));
    const terms = await read(path);
    strictEqual(terms[0]['@id'], entry.ontology);
    strictEqual(terms[1]['@id'], entry.class);
    strictEqual(terms[1]['https://atomicdata.dev/properties/name'], name);
    deepStrictEqual(terms[1], await read(entry.class.slice(base.length)));
    for (const term of terms) {
      const id = term['@id'];
      ok(
        id.startsWith(base) || id.startsWith('atomic:prop:'),
        `${id} is outside ${base}`,
      );
      if (seen.has(id)) continue;
      seen.add(id);
      rows.push(JSON.stringify(term));
    }
  }
}

await writeFile(
  new URL('syncables-v1.json', output),
  '[\n' + rows.join(',\n') + '\n]\n',
);
const commit = execFileSync('git', ['-C', checkout, 'rev-parse', 'HEAD'], {
  encoding: 'utf8',
}).trim();
await writeFile(
  new URL('syncables-v1.pin', output),
  `ontola/atomic-plugins@${commit} ontology/syncables/v1\n`,
);
console.log(`Wrote ${rows.length} resources from atomic-plugins@${commit}`);
