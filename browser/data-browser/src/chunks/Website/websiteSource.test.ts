// @vitest-environment jsdom
import { describe, expect, it } from 'vitest';
import {
  editableTexts,
  parseHtml,
  relativePath,
  replaceSourceText,
  resolveFile,
  WebsiteChangedError,
} from './websiteSource';

describe('replaceSourceText', () => {
  const texts = (source: string) =>
    editableTexts(parseHtml(source)).map(text => text.data.trim());
  const change = (source: string, index: number, text: string) =>
    changeIn(source, source, index, text);
  /** `seen` is what the person looked at, `source` what is stored now. */
  const changeIn = (
    source: string,
    seen: string,
    number: number,
    text: string,
  ) =>
    replaceSourceText(
      { 'index.html': source },
      { file: 'index.html', number, source: seen },
      text,
    )['index.html'];

  it('changes one text and leaves the rest as it was written', () => {
    const source = `<!DOCTYPE html>
<html><head><title>Hi</title><style>a > b { color: red }</style></head>
<body CLASS=x>
  <!-- Hi --><h1 title="a > Hi">Hi</h1><textarea>Hi</textarea>
  <p>Hi</p><p>&eacute;&nbsp;&lt;3 &amp;amp;</p>
</body></html>`;

    expect(texts(source)).toEqual(['Hi', 'Hi', 'é\u00a0<3 &amp;']);
    expect(change(source, 0, 'Hey')).toBe(
      source.replace('Hi">Hi</h1>', 'Hi">Hey</h1>'),
    );
    expect(change(source, 1, ' Hey ')).toBe(source.replace('<p>Hi', '<p>Hey'));
    expect(change(source, 2, '&amp; <b>')).toBe(
      source.replace('&eacute;&nbsp;&lt;3 &amp;amp;', '&amp;amp; &lt;b&gt;'),
    );
    expect(change(source, 0, 'Hi')).toBe(source);
  });

  it('keeps the spaces around a text, so words do not run together', () => {
    expect(change('<p>One <b>two</b> three</p>', 2, 'four')).toBe(
      '<p>One <b>two</b> four</p>',
    );
  });

  it('passes over what a template repeats', () => {
    const source = '<template data-each="t"><p>Same</p></template><p>Same</p>';
    expect(texts(source)).toEqual(['Same']);
    expect(change(source, 0, 'Other')).toBe(
      '<template data-each="t"><p>Same</p></template><p>Other</p>',
    );
  });

  it('changes a text in markup the browser had to repair', () => {
    const changed = change('<table>Lost<tr><td>In</table>', 0, 'Found');
    expect(texts(changed)).toEqual(['Found', 'In']);
  });

  it('finds the text again when others changed around it', () => {
    const seen = '<h1>Bread</h1><p>Open</p><p>Bread</p>';

    // One was added before it, one was removed, another was written anew.
    expect(changeIn(`<p>New</p>${seen}`, seen, 1, 'Closed')).toBe(
      '<p>New</p><h1>Bread</h1><p>Closed</p><p>Bread</p>',
    );
    expect(changeIn('<p>Open</p><p>Bread</p>', seen, 2, 'Cake')).toBe(
      '<p>Open</p><p>Cake</p>',
    );
    expect(changeIn(seen.replace('Open', 'Shut'), seen, 2, 'Cake')).toBe(
      '<h1>Bread</h1><p>Shut</p><p>Cake</p>',
    );
  });

  it('never writes over what someone else wrote', () => {
    const seen = '<h1>Bread</h1><p>Open</p>';

    for (const now of ['<h1>Cake</h1><p>Open</p>', '<p>Open</p>'])
      expect(() => changeIn(now, seen, 0, 'Mine')).toThrow(WebsiteChangedError);
    expect(() =>
      replaceSourceText(
        {},
        { file: 'index.html', number: 0, source: seen },
        'x',
      ),
    ).toThrow(WebsiteChangedError);
  });
});

it('finds a file from any page and writes how to get there', () => {
  const files = { 'index.html': '', 'a/b/index.html': '', 'css/x.css': '' };

  expect(resolveFile(files, 'a/b/index.html', '/')).toBe('index.html');
  expect(resolveFile(files, 'index.html', '/a/b')).toBe('a/b/index.html');
  expect(resolveFile(files, 'a/b/index.html', '../../css/x.css?v=1')).toBe(
    'css/x.css',
  );
  expect(resolveFile(files, 'index.html', '//other.example/')).toBeUndefined();
  expect(resolveFile(files, 'index.html', 'mailto:a@b.c')).toBeUndefined();

  expect(relativePath('a/b/index.html', 'index.html')).toBe('../../index.html');
  expect(relativePath('a/b/index.html', 'a/c/index.html')).toBe(
    '../c/index.html',
  );
  expect(relativePath('index.html', 'css/x.css')).toBe('css/x.css');
});
