import { css } from 'styled-components';
import type { AtomicTheme } from './buildTheme.js';

const atomic = (p: { theme: object }) => p.theme as AtomicTheme;

/**
 * The theme as CSS variables, for plain stylesheets: every colour as
 * `--color-*` (`textLight2` is `--color-text-light-2`), the fonts, the radius
 * and what `@tomic/service-ui` reads.
 */
export const themeVars = css`
  ${p =>
    Object.entries(atomic(p).colors)
      .filter(([, value]) => typeof value === 'string')
      .map(
        ([name, value]) =>
          `--color-${name.replace(/[A-Z0-9]/g, c => `-${c.toLowerCase()}`)}: ${value};`,
      )
      .join('\n')}
  --font-header: ${p => atomic(p).fontFamilyHeader};
  --font-body: ${p => atomic(p).fontFamily};
  --radius: ${p => atomic(p).radius};
  --service-accent: ${p => atomic(p).colors.main};
  --service-surface: ${p => atomic(p).colors.bg};
  --service-on-accent: ${p => atomic(p).colors.bg};
  --service-muted: ${p => atomic(p).colors.textLight};
  --service-text: ${p => atomic(p).colors.text};
  --service-border: ${p => atomic(p).colors.bg2};
  --service-input-bg: ${p => atomic(p).colors.bg};
  --service-radius: ${p => atomic(p).radius};
`;

/** Links, headings, paragraphs and lists, for a host's global style. */
export const elementStyles = css`
  a {
    color: ${p => atomic(p).colors.main};
  }

  h1 {
    font-size: ${p => atomic(p).fontSizeH1}rem;
  }

  h2 {
    font-size: 1.7rem;
  }

  h1,
  h2,
  h3,
  h4,
  h5,
  h6 {
    margin-bottom: ${p => atomic(p).size()};
    font-weight: bold;
    font-family: ${p => atomic(p).fontFamilyHeader};
    line-height: 1em;
    margin-top: 0;
    word-break: break-word;
  }

  i {
    font-style: italic;
  }

  p {
    margin-top: 0;
    margin-bottom: ${p => atomic(p).size()};
  }

  ul {
    margin-top: 0;
    margin-bottom: ${p => atomic(p).size()};
    padding: 0;

    li {
      list-style-type: disc;
      margin-left: ${p => atomic(p).size(7)};
      margin-bottom: ${p => atomic(p).size(2)};
    }
  }

  b {
    font-weight: bold;
  }
`;
