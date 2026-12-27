// @wc-ignore-file

export interface RichNode {
  type: string;
  text?: string;
  attrs?: Record<string, unknown>;
  marks?: { type: string; attrs?: Record<string, unknown> }[];
  content?: RichNode[];
}
export const escapeHtml = (value: string): string =>
  value.replace(
    /[&<>"']/g,
    char =>
      ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[
        char
      ]!,
  );

/** Closed export vocabulary: unknown Atomic embeds fail instead of reading more data. */
export function renderDocument(node: RichNode, depth = 0): string {
  if (depth > 80) throw new Error('Document nesting exceeds the export limit.');
  const inner = () =>
    (node.content ?? []).map(n => renderDocument(n, depth + 1)).join('');

  if (node.type === 'text') {
    let text = escapeHtml(node.text ?? '');

    for (const mark of node.marks ?? []) {
      const tag = (
        {
          bold: 'strong',
          italic: 'em',
          strike: 's',
          code: 'code',
          underline: 'u',
        } as Record<string, string>
      )[mark.type];
      if (tag) text = `<${tag}>${text}</${tag}>`;
      else if (mark.type === 'link') {
        const href = String(mark.attrs?.href ?? '');
        if (!/^(https?:\/\/|mailto:|#)/i.test(href))
          throw new Error(
            'Unsupported document link. Use a public HTTPS link.',
          );
        text = `<a href="${escapeHtml(href)}" rel="noopener noreferrer">${text}</a>`;
      } else if (mark.type !== 'textStyle')
        throw new Error(`Unsupported text formatting: ${mark.type}`);
    }

    return text;
  }

  if (node.type === 'doc') return inner();
  if (node.type === 'hardBreak') return '<br>';
  if (node.type === 'horizontalRule') return '<hr>';

  if (node.type === 'heading') {
    const level = Number(node.attrs?.level);
    if (!Number.isInteger(level) || level < 1 || level > 6)
      throw new Error('Invalid heading level.');

    return `<h${level}>${inner()}</h${level}>`;
  }

  if (node.type === 'image') {
    const src = String(node.attrs?.src ?? '');
    // No live private media URLs in a supposedly self-contained release.
    if (!/^\/assets\/[a-f0-9]{64}\.(png|jpeg|webp|gif)$/.test(src))
      throw new Error(
        'Image export requires a packaged PNG, JPEG, WebP or GIF blob asset.',
      );

    return `<img src="${escapeHtml(src)}" alt="${escapeHtml(String(node.attrs?.alt ?? ''))}">`;
  }

  const tag = (
    {
      paragraph: 'p',
      bulletList: 'ul',
      orderedList: 'ol',
      listItem: 'li',
      blockquote: 'blockquote',
      codeBlock: 'pre',
      table: 'table',
      tableRow: 'tr',
      tableHeader: 'th',
      tableCell: 'td',
      taskList: 'ul',
      taskItem: 'li',
      'note-block': 'aside',
    } as Record<string, string>
  )[node.type];
  if (!tag)
    throw new Error(
      `Cannot export ${node.type}. Select its public content explicitly instead of embedding a live resource.`,
    );
  const checked =
    node.type === 'taskItem' ? `${node.attrs?.checked ? '☑' : '☐'} ` : '';

  return `<${tag}>${checked}${inner()}</${tag}>`;
}
