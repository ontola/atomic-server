import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { runInNewContext } from 'node:vm';
import ts from 'typescript';
import { Store, Resource, core, Datatype } from '../../lib/dist/index.js';

// Execute the actual browser helper without registering its Playwright tests.
// The SDK build is also required by the E2E spec's ordinary typecheck.
const source = await readFile(
  new URL('../tests/localized-text.spec.ts', import.meta.url),
  'utf8',
);
const parsed = ts.createSourceFile(
  'localized-text.spec.ts',
  source,
  ts.ScriptTarget.Latest,
);
const declarations = parsed.statements.filter(
  statement =>
    ts.isVariableStatement(statement) &&
    statement.declarationList.declarations.some(
      declaration =>
        ts.isIdentifier(declaration.name) &&
        (declaration.name.text === 'localizedMapOf' ||
          /^[A-Z_]+$/.test(declaration.name.text)),
    ),
);
const compiled = ts.transpileModule(
  declarations.map(statement => statement.getText(parsed)).join('\n') +
    '\nexport { localizedMapOf };',
  {
    compilerOptions: {
      target: ts.ScriptTarget.ES2022,
      module: ts.ModuleKind.ESNext,
    },
  },
).outputText;
const { localizedMapOf } = await import(
  `data:text/javascript;base64,${Buffer.from(compiled).toString('base64')}`
);

function fixture() {
  const store = new Store({
    serverUrl: 'https://fixture.invalid',
    noServer: true,
  });
  let fetches = 0;
  store.injectFetch(async () => {
    fetches++;
    throw new Error('Localized map lookup must not fetch');
  });

  const add = (subject, values, isNew = false) => {
    const resource = new Resource(subject, isNew);
    resource.applyHydratedValues(values);
    store.addResource(resource);

    return resource;
  };

  const tableSubject = 'https://fixture.invalid/table';
  const classSubject = 'https://fixture.invalid/row-class';
  const columnSubject = 'https://fixture.invalid/tagline';
  const page = {
    evaluate(callback, args) {
      const location = new URL(
        `https://fixture.invalid/app/show?subject=${encodeURIComponent(tableSubject)}`,
      );

      return runInNewContext(`(${callback.toString()})(args)`, {
        window: { store, location },
        location,
        URL,
        args,
      });
    },
  };

  const registerColumnAndRow = () => {
    add(columnSubject, [[core.properties.datatype, Datatype.LOCALIZEDTEXT]]);
    add(classSubject, [
      [core.properties.requires, [core.properties.name]],
      [core.properties.recommends, [columnSubject]],
    ]);
    add(tableSubject, [[core.properties.classtype, classSubject]]);
    add('https://fixture.invalid/row', [
      [core.properties.parent, tableSubject],
      [core.properties.name, 'r1'],
      [columnSubject, { en: 'Hello' }],
    ]);
  };

  return {
    add,
    page,
    registerColumnAndRow,
    columnSubject,
    get fetches() {
      return fetches;
    },
  };
}

test('a retained column-form draft cannot replace the registered table column', async () => {
  const control = fixture();
  // Signing genesis can clear `new` before a form draft has ever been saved.
  control.add('https://fixture.invalid/form-draft', [
    [core.properties.name, 'tagline'],
    [core.properties.datatype, Datatype.LOCALIZEDTEXT],
  ]);
  control.registerColumnAndRow();

  assert.deepEqual(await localizedMapOf(control.page, 'r1'), { en: 'Hello' });
  assert.equal(control.fetches, 0);
});

test('a same-name row in another table cannot supply the localized value', async () => {
  const control = fixture();
  control.add('https://fixture.invalid/other-row', [
    [core.properties.parent, 'https://fixture.invalid/other-table'],
    [core.properties.name, 'r1'],
    [control.columnSubject, { en: 'Wrong table' }],
  ]);
  control.registerColumnAndRow();

  assert.deepEqual(await localizedMapOf(control.page, 'r1'), { en: 'Hello' });
  assert.equal(control.fetches, 0);
});
