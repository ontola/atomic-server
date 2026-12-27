// @wc-ignore-file
import { z } from 'zod';
import { escapeHtml } from './renderWebsite';
import { pageFile, type WebsiteFiles } from './websiteSource';

const resourceSubject = z.string().min(1).max(2048);
const color = z.string().regex(/^#[0-9a-fA-F]{6}$/);
const table = z.object({
  table: resourceSubject,
  title: z.string().max(120),
  layout: z.enum(['grid', 'table']),
  // Only these rows were public, whatever was added to the table since.
  rows: z.array(resourceSubject).max(200),
  columns: z
    .array(z.object({ property: resourceSubject, label: z.string().max(120) }))
    .min(1)
    .max(20),
});
const page = z.object({
  path: z.string().regex(/^\/(?:[a-z0-9]+(?:-[a-z0-9]+)*\/)*$/),
  title: z.string().min(1).max(120),
  documents: z.array(resourceSubject).max(30),
  media: z
    .array(
      z.object({
        subject: resourceSubject,
        alt: z.string().max(400),
        caption: z.string().max(400).optional(),
      }),
    )
    .optional(),
  sections: z
    .array(
      z.object({
        kind: z.enum(['intro', 'document', 'table', 'gallery']),
        index: z.number().int().min(0),
        span: z.enum(['full', 'half', 'third']),
        className: z.string().regex(/^[a-zA-Z0-9 _-]{0,120}$/),
      }),
    )
    .optional(),
  tables: z.array(table).max(10),
});

/** The fixed design of a website before it was made of files. */
export const websiteConfigV1Schema = z.object({
  version: z.literal(1),
  title: z.string().min(1).max(120),
  description: z.string().max(400),
  language: z.string().regex(/^[a-z]{2,3}(?:-[A-Z]{2})?$/),
  accent: color,
  background: color,
  font: z.enum(['sans', 'serif']),
  css: z.string().max(20000),
  pages: z.array(page).min(1).max(30),
});

export type WebsiteConfigV1 = z.infer<typeof websiteConfigV1Schema>;
type Page = WebsiteConfigV1['pages'][number];

/**
 * The same website as files. It shows what was selected and nothing more:
 * chosen rows stay chosen rows and do not become the whole table.
 */
export function convertWebsite(config: WebsiteConfigV1): {
  title: string;
  files: WebsiteFiles;
} {
  return {
    title: config.title,
    files: {
      ...Object.fromEntries(
        config.pages.map(item => [
          pageFile(item.path),
          convertPage(config, item),
        ]),
      ),
      'style.css': convertStyle(config),
    },
  };
}

function convertPage(config: WebsiteConfigV1, current: Page): string {
  const title = escapeHtml(config.title);
  const description = escapeHtml(config.description);
  const parts = {
    intro: [
      `<section class="intro"><p class="eyebrow">${title}</p><h1>${escapeHtml(current.path === '/' ? config.title : current.title)}</h1><p>${description}</p></section>`,
    ],
    document: current.documents.map(
      subject => `<article data-document="${escapeHtml(subject)}"></article>`,
    ),
    table: current.tables.map(convertTable),
    gallery: current.media?.length
      ? [
          `<section class="gallery"><div class="cards">\n${current.media
            .map(
              ({ subject, alt, caption }) =>
                `<figure><img data-file="${escapeHtml(subject)}" alt="${escapeHtml(alt)}">${caption ? `<figcaption>${escapeHtml(caption)}</figcaption>` : ''}</figure>`,
            )
            .join('\n')}\n</div></section>`,
        ]
      : [],
  };
  const main = current.sections
    ? `<div class="page-layout">\n${current.sections
        .map(
          ({ kind, index, span, className }) =>
            `<div class="${`span-${span} ${className}`.trim()}">${parts[kind][index] ?? ''}</div>`,
        )
        .join('\n')}\n</div>`
    : [
        ...parts.intro,
        ...parts.document,
        ...parts.table,
        ...parts.gallery,
      ].join('\n');
  const navigation = config.pages
    .map(
      ({ path, title: name }) =>
        `<a href="${path}"${path === current.path ? ' aria-current="page"' : ''}>${escapeHtml(name)}</a>`,
    )
    .join('');

  return `<!doctype html>
<html lang="${config.language}">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>${escapeHtml(current.title)} · ${title}</title>
<meta name="description" content="${description}">
<link rel="stylesheet" href="/style.css">
</head>
<body>
<header><a class="brand" href="/">${title}</a><nav aria-label="Pages">${navigation}</nav></header>
<main>
${main}
</main>
<footer>${title}</footer>
</body>
</html>
`;
}

function convertTable({
  title,
  layout,
  rows,
  columns,
}: Page['tables'][number]) {
  const field = (property: string) => `data-field="${escapeHtml(property)}"`;
  const content =
    layout === 'grid'
      ? `<div class="cards">\n${rows
          .map(
            row =>
              `<dl class="card" data-resource="${escapeHtml(row)}">${columns
                .map(
                  ({ property, label }) =>
                    `<dt>${escapeHtml(label)}</dt><dd ${field(property)}></dd>`,
                )
                .join('')}</dl>`,
          )
          .join('\n')}\n</div>`
      : `<div class="table-wrap"><table><thead><tr>${columns
          .map(({ label }) => `<th>${escapeHtml(label)}</th>`)
          .join('')}</tr></thead><tbody>\n${rows
          .map(
            row =>
              `<tr data-resource="${escapeHtml(row)}">${columns
                .map(({ property }) => `<td ${field(property)}></td>`)
                .join('')}</tr>`,
          )
          .join('\n')}\n</tbody></table></div>`;

  return `<section><h2>${escapeHtml(title)}</h2>${content}</section>`;
}

const convertStyle = ({ accent, background, font, css }: WebsiteConfigV1) =>
  `:root {
  --accent: ${accent};
  --paper: ${background};
  color: #202721;
  background: var(--paper);
  font-family: ${font === 'serif' ? "Georgia, 'Times New Roman', serif" : 'system-ui, sans-serif'};
  line-height: 1.7;
  font-size: 18px;
}
* { box-sizing: border-box; }
body { margin: 0; }
a { color: var(--accent); text-underline-offset: .2em; }
header, main, footer { width: min(1100px, 90%); margin: auto; }
header { padding: 2rem 0; border-bottom: 1px solid #0002; display: flex; gap: 2rem; justify-content: space-between; align-items: center; }
.brand { font-size: 1.35rem; font-weight: bold; text-decoration: none; }
nav { display: flex; gap: 1.5rem; flex-wrap: wrap; }
nav a { text-decoration: none; font: .85rem system-ui; }
nav a[aria-current] { border-bottom: 2px solid var(--accent); }
main { padding: 4rem 0 6rem; }
.intro { max-width: 800px; margin-bottom: 4rem; }
.eyebrow { font: .75rem system-ui; text-transform: uppercase; letter-spacing: .2em; color: var(--accent); }
h1 { font-size: clamp(2.8rem, 7vw, 5.5rem); line-height: 1.05; letter-spacing: -.04em; margin: .5em 0; }
h2 { font-size: 2rem; line-height: 1.2; }
h3 { font-size: 1.4rem; }
article { max-width: 760px; margin: 0 0 4rem; }
article p { max-width: 68ch; }
img { max-width: 100%; height: auto; border-radius: 8px; }
blockquote, aside { border-left: 3px solid var(--accent); padding: .5rem 1.5rem; background: #00000005; }
pre { overflow: auto; padding: 1rem; background: #00000009; }
table { width: 100%; border-collapse: collapse; font: .9rem system-ui; }
th, td { text-align: left; padding: 1rem; border-bottom: 1px solid #0002; vertical-align: top; }
.table-wrap { overflow: auto; }
.cards { display: grid; grid-template-columns: repeat(auto-fit, minmax(min(260px, 100%), 1fr)); gap: 1.25rem; }
.card { border: 1px solid #0002; border-radius: 12px; padding: 1.5rem; background: #ffffff70; }
.card dt { font: .7rem system-ui; letter-spacing: .1em; text-transform: uppercase; color: var(--accent); margin-top: 1rem; }
.card dd { margin: 0; white-space: pre-wrap; }
footer { padding: 2rem 0; border-top: 1px solid #0002; font: .8rem system-ui; }
.page-layout { display: grid; grid-template-columns: repeat(6, minmax(0, 1fr)); gap: 2rem; }
.span-full { grid-column: span 6; }
.span-half { grid-column: span 3; }
.span-third { grid-column: span 2; }
.page-layout article { max-width: none; }
@media (max-width: 760px) { .span-half, .span-third { grid-column: span 6; } }
@media (max-width: 600px) { header { align-items: flex-start; flex-direction: column; } main { padding-top: 2rem; } }
${css}
`;
