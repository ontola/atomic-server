import { getAppLocale } from '@tomic/resource-ui/helpers/appLocale';
import { escapeHtml } from './renderWebsite';
import type { WebsiteConfig } from './websiteModel';

/** A first page to go on from, with a document's text when there is one. */
export function starterWebsite(
  title = 'My website',
  document?: string,
): WebsiteConfig {
  const intro = 'Click Edit to change this text.';
  const name = escapeHtml(title);
  const content = document
    ? `<article data-document="${escapeHtml(document)}"></article>`
    : `<h1>${name}</h1>\n    <p>${escapeHtml(intro)}</p>`;

  return {
    version: 2,
    title,
    files: {
      'index.html': /* @wc-ignore */ `<!doctype html>
<html lang="${getAppLocale()}">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>${name}</title>
  <link rel="stylesheet" href="/style.css">
</head>
<body>
  <header>${name}</header>
  <main>
    ${content}
  </main>
</body>
</html>
`,
      'style.css': STYLE,
    },
  };
}

const STYLE = `:root {
  --ink: #23211e;
  --paper: #faf8f4;
  --line: #ddd7cc;
}
* { box-sizing: border-box; }
body {
  margin: 0;
  background: var(--paper);
  color: var(--ink);
  font: 1.125rem/1.65 Charter, Georgia, serif;
}
header, main { width: min(44rem, 100% - 3rem); margin-inline: auto; }
header {
  padding-block: 1.75rem;
  border-bottom: 1px solid var(--line);
  font: 600 1rem/1.4 system-ui, sans-serif;
}
main { padding-block: clamp(3rem, 12vh, 7rem); overflow-wrap: anywhere; }
h1 {
  margin: 0 0 1.5rem;
  font-size: clamp(2.25rem, 9vw, 4rem);
  font-weight: 500;
  line-height: 1.08;
  letter-spacing: -0.02em;
}
h2, h3 { margin: 2.5em 0 0.5em; line-height: 1.25; }
a { color: inherit; text-underline-offset: 0.2em; }
img { max-width: 100%; height: auto; }
table { width: 100%; border-collapse: collapse; }
th, td { padding: 0.6rem 0.75rem 0.6rem 0; border-bottom: 1px solid var(--line); text-align: left; vertical-align: top; }
blockquote { margin-inline: 0; padding-left: 1.25rem; border-left: 2px solid var(--line); }
pre { overflow-x: auto; }
`;
