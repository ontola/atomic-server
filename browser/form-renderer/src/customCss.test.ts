import { describe, expect, it } from 'vitest';
import { wrapCustomCss } from './FormShell.js';
import { balanceCss, sanitizeCustomCss } from './customCss.js';

describe('wrapCustomCss', () => {
  it('returns undefined for nothing to inject', () => {
    expect(wrapCustomCss(undefined)).toBeUndefined();
    expect(wrapCustomCss('')).toBeUndefined();
    expect(wrapCustomCss('   \n\t ')).toBeUndefined();
  });

  it('puts the CSS in the custom layer, after the base layer', () => {
    const wrapped = wrapCustomCss('.atomic-form-card { color: red }')!;

    expect(wrapped).toContain('@layer atomic-form-custom');
    // The layer must be the one `style.css` declares second, or the base
    // stylesheet would win on every rule.
    expect(wrapped).not.toContain('atomic-form-base');
    expect(wrapped).toContain('.atomic-form-card { color: red }');
  });

  it('scopes the CSS to the form root', () => {
    const wrapped = wrapCustomCss('body { display: none }')!;

    expect(wrapped).toContain('@scope (.atomic-form-shell)');
    // The @scope wrapper is what stops a preview's CSS repainting the builder
    // around it.
    expect(wrapped.indexOf('@scope')).toBeLessThan(
      wrapped.indexOf('body { display: none }'),
    );
  });

  it('leaves well-formed CSS as written where there is no CSS parser', () => {
    const css =
      '@media (width < 40rem) {\n  .atomic-form-card { padding: 0 }\n}';

    expect(wrapCustomCss(`\n${css}\n`)).toContain(css);
  });

  it('keeps every rule inside the scope when the CSS closes braces early', () => {
    const wrapped = wrapCustomCss(
      '}} body{display:none} @layer x{@scope(.y){',
    )!;

    expectAllInsideWrapper(wrapped);
    expect(wrapped).toContain('body{display:none}');
  });

  it('keeps every rule inside the scope for a range of broken input', () => {
    for (const css of [
      '} body { display: none }',
      'a { color: red } } } body { display: none } @scope (html) { a {',
      '/* } */ } body{display:none}',
      'a{} } @import url(https://example.com/x.css); body{color:red}',
      '.x\\} { color: red } } body { display: none }',
    ]) {
      const wrapped = wrapCustomCss(css);

      if (wrapped) expectAllInsideWrapper(wrapped);
    }
  });

  it('injects nothing when a browser could read the braces differently', () => {
    for (const css of [
      // A string that runs into a line end stops there in a browser.
      'a::after { content: "\n } body { display: none } " }',
      // Unquoted url() is one token: its braces and comments are not CSS.
      'a { background: url({) } } body { display: none }',
      'a { background: u\\72l(/*) } } body {} c { d: url(*/) }',
      'a { width: calc(1px } body { display: none }',
      'a[x="1" } body { display: none }',
      '/* never closed } body { display: none }',
      'a { content: "never closed',
    ]) {
      expect(wrapCustomCss(css)).toBeUndefined();
    }
  });

  it('reads an unquoted url() as one token, as a browser does', () => {
    // The `/*` inside url() opens no comment, so the second `}` is a stray
    // one: it is left out, and the block left open at the end is closed.
    expect(balanceCss('a{b:url(/*)}} body{display:none} c{{d:url(*/)}')).toBe(
      'a{b:url(/*)} body{display:none} c{{d:url(*/)}\n}',
    );
  });

  it('drops @import and keeps the rules around it', () => {
    const css = sanitizeCustomCss(
      '@import url("https://example.com/a.css");\n@IMPORT "b.css" screen;\n.a { color: red }\n@import-ish { }',
    )!;

    expect(css).not.toMatch(/@import\s/i);
    expect(css).not.toContain('example.com');
    expect(css).toContain('.a { color: red }');
    expect(css).toContain('@import-ish');
  });

  it('keeps valid CSS that only looks unusual', () => {
    for (const css of [
      '.a { background: url("x}.png") }',
      '.a { background: url( https://example.com/a.png ) }',
      '.sm\\:p-2:hover { padding: 2px }',
      '.a::before { content: "}" }',
      '@media (width < 40rem) { .a { color: red; & .b { color: blue } } }',
      '.a:is(.b, [data-x="}"]) { color: red }',
    ]) {
      expect(balanceCss(css)).toBe(css);
    }
  });

  it('closes blocks left open', () => {
    expect(balanceCss('@media print { .a { color: red')).toBe(
      '@media print { .a { color: red\n}\n}',
    );
  });

  it('refuses CSS over the size the server accepts', () => {
    expect(
      sanitizeCustomCss(
        `.a{color:red}${' '.repeat(10)}${'/**/'.repeat(13000)}`,
      ),
    ).toBeUndefined();
  });
});

/**
 * Counts braces the plain way (the inputs above that reach this have no
 * strings or comments holding braces after sanitizing, bar the comment case,
 * which is stripped first): inside the wrapper the depth stays at 2 or more
 * until its own two closing braces, which are the last thing in the text.
 */
function expectAllInsideWrapper(wrapped: string): void {
  const open = '@layer atomic-form-custom {\n@scope (.atomic-form-shell) {\n';
  const close = '\n}\n}';

  expect(wrapped.startsWith(open)).toBe(true);
  expect(wrapped.endsWith(close)).toBe(true);

  const inner = wrapped
    .slice(open.length, wrapped.length - close.length)
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/\\[\s\S]/g, '');
  let depth = 0;

  for (const c of inner) {
    if (c === '{') depth++;
    if (c === '}') depth--;

    expect(depth).toBeGreaterThanOrEqual(0);
  }

  expect(depth).toBe(0);
}
