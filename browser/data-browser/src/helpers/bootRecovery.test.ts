import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import ts from 'typescript';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { markBootEntryLoaded } from './bootRecovery';

function readBootGuard(): string {
  const html = readFileSync(
    new URL('../../index.html', import.meta.url),
    'utf8',
  );
  const script = [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)]
    .map(match => match[1])
    .find(source => source.includes('atomic.bootRetryAt'));
  if (!script) throw new Error('The HTML boot recovery guard is missing');

  return script;
}

const guard = readBootGuard();

const moduleScript = { tagName: 'SCRIPT', type: 'module' };

function fixture() {
  const data = new Map<string, string>();
  const storage = {
    getItem: (key: string) => data.get(key) ?? null,
    setItem: (key: string, value: string) => void data.set(key, value),
    removeItem: (key: string) => void data.delete(key),
  };
  let now = 1_700_000_000_000;
  const reload = vi.fn();
  vi.stubGlobal('sessionStorage', storage);

  // Each document gets the real inline guard, with the tab's storage retained
  // across reloads. Failed imports never execute the main entry success hook.
  const document = () => {
    let onError: (event: { target: unknown }) => void = () => {};
    runInNewContext(guard, {
      window: {
        addEventListener: (name: string, listener: typeof onError) => {
          if (name === 'error') onError = listener;
        },
      },
      sessionStorage: storage,
      Date: { now: () => now },
      console: { info: () => {} },
      location: { reload },
    });

    return (target: unknown = moduleScript) => onError({ target });
  };

  return {
    document,
    reload,
    storage,
    advance: (ms: number) => void (now += ms),
  };
}

afterEach(() => vi.unstubAllGlobals());

describe('boot recovery across documents', () => {
  it('recovers a later failed load after success without retrying consecutive failures', () => {
    const boot = fixture();
    boot.document()();
    expect(boot.reload).toHaveBeenCalledOnce();

    // A genuinely broken import graph must not enter an automatic reload loop.
    boot.advance(1_200);
    boot.document()();
    expect(boot.reload).toHaveBeenCalledOnce();

    // The recovered page evaluates its main entry. The next independent load
    // fails 27.6 s after the first error, as in the retained browser trace.
    markBootEntryLoaded();
    boot.advance(26_400);
    boot.document()();
    expect(boot.reload).toHaveBeenCalledTimes(2);

    boot.advance(100);
    boot.document()();
    expect(boot.reload).toHaveBeenCalledTimes(2);
  });

  it('does not reset recovery merely by importing the helper', async () => {
    const boot = fixture();
    boot.document()();
    vi.resetModules();
    await import('./bootRecovery');
    boot.document()();
    expect(boot.reload).toHaveBeenCalledOnce();
  });

  it('ignores failures of other resources and ordinary script errors', () => {
    const boot = fixture();
    const fail = boot.document();
    for (const target of [
      null,
      {},
      { tagName: 'IMG' },
      { tagName: 'SCRIPT', type: '' },
    ])
      fail(target);
    expect(boot.reload).not.toHaveBeenCalled();
    fail();
    expect(boot.reload).toHaveBeenCalledOnce();
  });

  it.each(['getItem', 'setItem', 'removeItem'] as const)(
    'does not throw or loop when sessionStorage.%s is blocked',
    operation => {
      const boot = fixture();

      boot.storage[operation] = () => {
        throw new Error('storage is blocked');
      };

      expect(() => markBootEntryLoaded()).not.toThrow();
      for (let i = 0; i < 3; i++) expect(() => boot.document()()).not.toThrow();

      expect(boot.reload.mock.calls.length).toBeLessThanOrEqual(1);
    },
  );

  it('tolerates the sessionStorage getter throwing after a successful load', () => {
    fixture();
    Object.defineProperty(globalThis, 'sessionStorage', {
      configurable: true,
      get: () => {
        throw new Error('storage is blocked');
      },
    });
    expect(() => markBootEntryLoaded()).not.toThrow();
  });

  it('calls the recovery reset from the actual entry body before mounting', () => {
    const source = ts.createSourceFile(
      'index.tsx',
      readFileSync(new URL('../index.tsx', import.meta.url), 'utf8'),
      ts.ScriptTarget.Latest,
      true,
      ts.ScriptKind.TSX,
    );
    const imports = source.statements.filter(ts.isImportDeclaration);
    const imported = imports.find(
      statement =>
        ts.isStringLiteral(statement.moduleSpecifier) &&
        statement.moduleSpecifier.text === './helpers/bootRecovery',
    );
    const bindings = imported?.importClause?.namedBindings;
    const binding =
      bindings && ts.isNamedImports(bindings)
        ? bindings.elements.find(
            element =>
              (element.propertyName ?? element.name).text ===
              'markBootEntryLoaded',
          )?.name.text
        : undefined;
    expect(binding).toBeDefined();
    const call = source.statements.find(
      statement =>
        ts.isExpressionStatement(statement) &&
        ts.isCallExpression(statement.expression) &&
        ts.isIdentifier(statement.expression.expression) &&
        statement.expression.expression.text === binding,
    );
    expect(call).toBeDefined();
    const mount = source.statements.find(
      statement =>
        ts.isExpressionStatement(statement) &&
        ts.isCallExpression(statement.expression) &&
        statement.expression.expression.getText(source) === 'root.render',
    );
    expect(mount).toBeDefined();
    expect(call!.getStart(source)).toBeGreaterThan(imports.at(-1)!.end);
    expect(call!.end).toBeLessThan(mount!.pos);
  });
});
