/** The cascade layer a form owner's custom CSS is injected into. Declared
 * (empty) by `style.css` after `atomic-form-base`, so these rules win over
 * everything the renderer ships no matter how specific ours are — and no
 * matter whether this `<style>` element is parsed before or after the
 * stylesheet. */
export const CUSTOM_LAYER = 'atomic-form-custom';

/** Same cap as the server (`server/src/forms.rs::MAX_CUSTOM_CSS_BYTES`). */
const MAX_CUSTOM_CSS_LENGTH = 50 * 1024;

/**
 * Wraps a form owner's CSS so it lands in the `atomic-form-custom` layer and
 * cannot escape the form's own root element.
 *
 * The `@scope` matters most for the builder's Preview dialog, which renders a
 * `FormShell` inside the data-browser: unscoped, a `body { background: black }`
 * would repaint the builder around it. Scoping the same way in both places
 * also keeps the preview a faithful preview — the published runtime obeys
 * exactly the rules the dialog did.
 *
 * Inside the scope, `:scope` is the form root. That is where an owner
 * overrides the theme variables (`:scope { --atomic-form-accent: #f0f }`),
 * since `:root` refers to the document element and is therefore out of reach.
 *
 * The CSS is never pasted in as written: `sanitizeCustomCss` first makes it
 * structurally sound, so text that closes braces early cannot end the wrapper
 * and put rules outside it. The server does the same for a published form
 * (`server/src/forms.rs::sanitize_custom_css`); the builder's preview shows
 * CSS that has not been through the server, and a form can be shared with
 * other editors, so the renderer does not rely on that.
 */
export function wrapCustomCss(css: string | undefined): string | undefined {
  const sanitized = sanitizeCustomCss(css);

  if (!sanitized) return undefined;

  return `@layer ${CUSTOM_LAYER} {\n@scope (.atomic-form-shell) {\n${sanitized}\n}\n}`;
}

/**
 * Custom CSS as a list of complete rules, or `undefined` when there is nothing
 * safe to inject.
 *
 * Two steps:
 *
 * 1. Where the platform has constructed stylesheets (every browser the app
 *    supports), the text is parsed by the browser's own CSS parser and written
 *    back from the parsed rules, without `@import`. What does not parse is
 *    dropped, as the browser would drop it anyway.
 * 2. The result is then checked token by token (`balanceCss`), whatever
 *    produced it. This is the step the guarantee rests on: its output has
 *    every block closed, no closing brace without an opening one, and nothing
 *    whose tokens a browser could read differently.
 */
export function sanitizeCustomCss(css: string | undefined): string | undefined {
  const trimmed = css?.trim();

  if (!trimmed || trimmed.length > MAX_CUSTOM_CSS_LENGTH) return undefined;

  const reserialized = reserialize(trimmed);

  if (reserialized === undefined) return undefined;

  return balanceCss(reserialized)?.trim() || undefined;
}

/** Parse with the platform's CSS parser and print the rules back, or return
 * the text unchanged where there is no such parser (Node, tests). */
function reserialize(css: string): string | undefined {
  if (
    typeof CSSStyleSheet === 'undefined' ||
    typeof CSSStyleSheet.prototype.replaceSync !== 'function'
  ) {
    return css;
  }

  try {
    const sheet = new CSSStyleSheet();
    sheet.replaceSync(css);

    return Array.from(sheet.cssRules)
      .filter(rule => !/^\s*@import\b/i.test(rule.cssText))
      .map(rule => rule.cssText)
      .join('\n');
  } catch {
    return undefined;
  }
}

const NEWLINE = /[\n\r\f]/;

/**
 * A structural pass over CSS text, following the tokens of CSS Syntax that
 * decide where blocks begin and end.
 *
 * Returns the text with stray closing braces removed, unclosed blocks closed
 * and top-level `@import` statements removed. Returns `undefined` (inject
 * nothing) where a browser could see a brace this pass does not, or the other
 * way round:
 *
 * - a string that runs into a line end, or an unterminated string or comment
 * - a brace inside parentheses or square brackets
 * - an unquoted `url(…)` that holds a brace or never closes (a browser reads
 *   its content as one token, comments and quotes included), or a function
 *   whose name is written with escapes, which could be such a `url`
 * - parentheses or brackets still open at the end
 */
export function balanceCss(css: string): string | undefined {
  let out = '';
  /** Open `{` blocks. */
  let depth = 0;
  /** Open `(` and `[`, as the closer each one waits for. */
  const groups: string[] = [];
  /** Where the current top-level statement starts in `out`. */
  let statementStart = 0;
  /** The identifier that ends right before position `i`, as written. */
  let ident = '';
  let identEscaped = false;
  let i = 0;

  while (i < css.length) {
    const c = css[i];

    if (/[\w-]/.test(c) || c.charCodeAt(0) > 0x7f) {
      ident += c;
      out += c;
      i++;
      continue;
    }

    const name = ident;
    const nameEscaped = identEscaped;

    if (c !== '\\') {
      ident = '';
      identEscaped = false;
    }

    if (c === '/' && css[i + 1] === '*') {
      const end = css.indexOf('*/', i + 2);

      if (end === -1) return undefined;

      out += css.slice(i, end + 2);
      i = end + 2;
      continue;
    }

    if (c === '"' || c === "'") {
      let j = i + 1;

      for (;;) {
        if (j >= css.length) return undefined;

        const s = css[j];

        if (s === '\\') {
          // An escaped line end continues the string; any other escaped
          // character is part of it.
          j += css[j + 1] === '\r' && css[j + 2] === '\n' ? 3 : 2;
          continue;
        }

        if (NEWLINE.test(s)) return undefined;

        j++;

        if (s === c) break;
      }

      out += css.slice(i, j);
      i = j;
      continue;
    }

    if (c === '\\') {
      // Outside a string a backslash escapes the next character (not a line
      // end), which is then never a brace, quote or parenthesis.
      const next = css[i + 1];

      if (next === undefined) return undefined;

      if (NEWLINE.test(next)) {
        out += c;
        i++;
        continue;
      }

      ident += c + next;
      identEscaped = true;
      out += c + next;
      i += 2;
      continue;
    }

    if (c === '(' && nameEscaped) return undefined;

    if (c === '(' && name.toLowerCase() === 'url') {
      let j = i + 1;

      while (/\s/.test(css[j] ?? '')) j++;

      if (css[j] !== '"' && css[j] !== "'") {
        // Unquoted: one token up to the next `)`.
        for (;;) {
          const u = css[j];

          if (u === undefined || u === '{' || u === '}') return undefined;

          if (u === '\\') {
            j += 2;
            continue;
          }

          j++;

          if (u === ')') break;
        }

        out += css.slice(i, j);
        i = j;
        continue;
      }
    }

    if (c === '(' || c === '[') {
      groups.push(c === '(' ? ')' : ']');
      out += c;
      i++;
      continue;
    }

    if (c === ')' || c === ']') {
      if (groups[groups.length - 1] === c) groups.pop();
      out += c;
      i++;
      continue;
    }

    if (c === '{') {
      if (groups.length > 0) return undefined;

      depth++;
      out += c;
      i++;
      continue;
    }

    if (c === '}') {
      if (groups.length > 0) return undefined;

      i++;

      // A closing brace with nothing open would end the wrapper: leave it out.
      if (depth === 0) continue;

      depth--;
      out += c;

      if (depth === 0) {
        out = withoutImport(out, statementStart);
        statementStart = out.length;
      }

      continue;
    }

    if (c === ';' && depth === 0 && groups.length === 0) {
      out = withoutImport(out + c, statementStart);
      statementStart = out.length;
      i++;
      continue;
    }

    out += c;
    i++;
  }

  if (groups.length > 0) return undefined;

  out = withoutImport(out, statementStart);

  // Close what was left open, as a browser does at the end of a stylesheet.
  return out + '\n}'.repeat(depth);
}

/** Drops the statement that starts at `start` when it is an `@import`. It
 * would do nothing inside the wrapper (`@import` only counts at the top of a
 * stylesheet), and the server strips it too. */
function withoutImport(out: string, start: number): string {
  const statement = out.slice(start).replace(/\/\*[\s\S]*?\*\//g, '');

  return /^\s*@import(?![\w-])/i.test(statement) ? out.slice(0, start) : out;
}
