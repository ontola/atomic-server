// Refresh from a reviewed atomic-plugins checkout:
// node scripts/import-syncable-schemas.mjs /path/to/atomic-plugins
// v1 source: ontola/atomic-plugins@eb2a6c297a1234216bc5742faf2a9c866bd2251d
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { deepStrictEqual, match, strictEqual } from 'node:assert';

const root = resolve(process.argv[2], 'ontology/syncables/v1');
const base = 'https://ontola.github.io/atomic-plugins/ontology/syncables/v1/';
const output = new URL(
  '../src/chunks/PluginRuns/syncableSchemas/',
  import.meta.url,
);
const read = async path =>
  JSON.parse(await readFile(resolve(root, path), 'utf8'));
await mkdir(output, { recursive: true });

// One lazy JSON-AD bundle per platform. Preserve the published definitions,
// including enum and link constraints, without a second schema generator.
for (const [platform, resources] of Object.entries(await read('index.json'))) {
  match(platform, /^[a-z0-9-]+$/);
  const rows = [];

  for (const [name, entry] of Object.entries(resources)) {
    const path = entry.ontology.slice(base.length);
    match(path, new RegExp('^' + platform + '/[a-z0-9-]+$'));
    const terms = await read(path);
    strictEqual(terms[0]['@id'], base + path);
    strictEqual(terms[0]['@id'], entry.ontology);
    strictEqual(terms[1]['@id'], entry.class);
    strictEqual(terms[1]['https://atomicdata.dev/properties/name'], name);
    deepStrictEqual(terms[1], await read(entry.class.slice(base.length)));
    rows.push(...terms.map(term => JSON.stringify(term)));
  }

  if (rows.length)
    await writeFile(
      new URL(platform + '.jsonad', output),
      '[\n' + rows.join(',\n') + '\n]\n',
    );
}
