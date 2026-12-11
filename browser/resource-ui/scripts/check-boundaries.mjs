import ts from 'typescript';
import { readFileSync, readdirSync, existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
const browser = path.resolve(
  process.argv[2] ?? fileURLToPath(new URL('../../', import.meta.url)),
);
const layerChecks = new Set(['resource-ui', 'table-page', 'ui']);
const failures = [];
const importsByFile = new Map();
const packages = new Map();
const edges = new Map();
let checked = 0;

// The workspace packages live directly under browser/. Read their published
// names so undeclared imports and exported package subpaths are covered too.
for (const dir of readdirSync(browser, { withFileTypes: true })) {
  const manifest = path.join(browser, dir.name, 'package.json');
  if (!dir.isDirectory() || !existsSync(manifest)) continue;
  const { name } = JSON.parse(readFileSync(manifest, 'utf8'));
  packages.set(dir.name, name);
  edges.set(name, new Map());
}

// Type-only clauses and named groups containing exclusively type specifiers
// create no value dependency. A default, namespace or bare import does.
function isTypeOnly(node) {
  const clause = node.importClause;
  if (node.isTypeOnly || clause?.isTypeOnly) return true;
  const named = (clause?.namedBindings ?? node.exportClause)?.elements;

  return (
    !clause?.name && named?.length > 0 && named.every(item => item.isTypeOnly)
  );
}

function packageForImport(specifier, filename) {
  if (specifier.startsWith('.')) {
    const target = path.resolve(path.dirname(filename), specifier);

    return packages.get(path.relative(browser, target).split(path.sep)[0]);
  }

  const [first, second] = specifier.split('/');

  return first.startsWith('@') ? first + '/' + second : first;
}

for (const [owner, name] of packages) {
  const root = path.join(browser, owner, 'src');
  if (!existsSync(root)) continue;

  for (const file of readdirSync(root, { recursive: true })) {
    if (
      !/\.[cm]?[jt]sx?$/.test(file) ||
      /\.(test|testing|spec)\.|\.d\.[cm]?ts$/.test(file)
    )
      continue;
    const checkLayer = layerChecks.has(owner);
    const checkGraph =
      !/\.bench\./.test(file) &&
      !file
        .split(path.sep)
        .some(dir =>
          ['tests', '__tests__', '__mocks__', 'fixtures', '.wuchale'].includes(
            dir,
          ),
        );
    if (!checkLayer && !checkGraph) continue;
    const filename = path.join(root, file);
    const source = ts.createSourceFile(
      filename,
      readFileSync(filename, 'utf8'),
      ts.ScriptTarget.Latest,
      true,
    );

    const imports = [];

    const inspect = node => {
      let spec;

      if (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) {
        spec = node.moduleSpecifier;
      } else if (
        ts.isCallExpression(node) &&
        (node.expression.kind === ts.SyntaxKind.ImportKeyword ||
          (ts.isIdentifier(node.expression) &&
            node.expression.text === 'require'))
      ) {
        spec = node.arguments[0];
      } else if (
        ts.isImportEqualsDeclaration(node) &&
        ts.isExternalModuleReference(node.moduleReference)
      ) {
        spec = node.moduleReference.expression;
      }

      if (
        checkGraph &&
        spec &&
        ts.isStringLiteralLike(spec) &&
        !isTypeOnly(node)
      ) {
        const target = packageForImport(spec.text, filename);
        const outgoing = edges.get(name);

        if (target !== name && edges.has(target) && !outgoing.has(target)) {
          outgoing.set(target, path.relative(browser, filename));
        }
      }

      if (checkLayer && spec && ts.isStringLiteralLike(spec)) {
        const value = spec.text;
        imports.push(value);
        if (
          value.startsWith('@atomic-shell/') ||
          /^@(components|chunks|helpers|hooks|views)\//.test(value)
        )
          failures.push(`${owner}/${file}: host import ${value}`);
        if (owner === 'resource-ui' && value.startsWith('@tomic/table-page'))
          failures.push(
            `${owner}/${file}: resource UI depends on its consumer`,
          );
        if (
          owner === 'ui' &&
          /^@tomic\/(react|lib|resource-ui|table-page)(\/|$)/.test(value)
        )
          failures.push(`${owner}/${file}: generic UI depends on SDK/page`);

        if (value.startsWith('.')) {
          const resolved = path.resolve(
            path.dirname(filename),
            value.split('?')[0],
          );
          if (!resolved.startsWith(root + path.sep))
            failures.push(
              `${owner}/${file}: relative import leaves package source: ${value}`,
            );
          const candidates = [
            resolved,
            resolved.replace(/\.js$/, '.ts'),
            resolved.replace(/\.js$/, '.tsx'),
          ];
          if (!value.includes('/.wuchale/') && !candidates.some(existsSync))
            failures.push(`${owner}/${file}: missing source ${value}`);
        }
      }

      ts.forEachChild(node, inspect);
    };

    inspect(source);
    if (checkLayer) importsByFile.set(filename, imports);
    if (checkGraph) checked++;
  }
}

// A back edge to a package on this DFS path closes a cycle. Record one real
// import site for each edge so a developer can trace it through the sources.
const finished = new Set();
const trail = [];

function visit(name) {
  const start = trail.indexOf(name);

  if (start >= 0) {
    const cycle = [...trail.slice(start), name];
    const sites = cycle
      .slice(0, -1)
      .map((from, i) => edges.get(from).get(cycle[i + 1]));
    failures.push(
      `Package import cycle: ${cycle.join(' -> ')}\n  ${sites.join('\n  ')}`,
    );

    return;
  }

  if (finished.has(name)) return;
  trail.push(name);
  for (const target of edges.get(name).keys()) visit(target);
  trail.pop();
  finished.add(name);
}

for (const name of edges.keys()) visit(name);

// Starting the locale download must not evaluate React or a UI/SDK package.
const pending = [
  path.join(browser, 'resource-ui/src/helpers/preloadLocale.ts'),
];
const visited = new Set();

while (pending.length) {
  const filename = pending.pop();
  if (visited.has(filename)) continue;
  visited.add(filename);

  for (const spec of importsByFile.get(filename) ?? []) {
    if (!spec.startsWith('.')) {
      if (!['wuchale/runtime', 'wuchale/load-utils/pure'].includes(spec))
        failures.push(`Locale preload imports a non-pure dependency: ${spec}`);
      continue;
    }

    const resolved = path.resolve(path.dirname(filename), spec);
    const target = [
      resolved,
      resolved.replace(/\.js$/, '.ts'),
      resolved.replace(/\.js$/, '.tsx'),
    ].find(existsSync);
    if (target) pending.push(target);
  }
}

if (failures.length) throw new Error(failures.join('\n'));
console.info(
  `Checked ${checked} JS/TS source modules for cross-package import cycles. UI layering and locale preload checks passed.`,
);
