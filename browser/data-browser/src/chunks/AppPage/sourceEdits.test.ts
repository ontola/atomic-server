import { describe, expect, it } from 'vitest';
import { shortenSubject } from '@tomic/react';
import { applySourceEdits, writeOutRefs } from './sourceEdits';

const SOURCE = `const partijenColumns = 1;
save(partijColumns);
draw();
draw();
`;

describe('writeOutRefs', () => {
  const subject = `atomic:a1B2c3-_${'x'.repeat(78)}`;
  const ref = shortenSubject(subject);

  it('writes out a known ref in any kind of quotes', () => {
    expect(writeOutRefs(`["${ref}", '${ref}', \`${ref}\`]`)).toBe(
      `["${subject}", '${subject}', \`${subject}\`]`,
    );
  });

  it('leaves colours, anchors and parts of a text alone', () => {
    const code = `"#a1b2c3d4"; '#top-of-page'; "go to ${ref}"; '${ref}"; url(${ref}); #${ref}`;
    expect(writeOutRefs(code)).toBe(code);
  });
});

describe('applySourceEdits', () => {
  it('replaces exact text, in order, each on what the last one left', () => {
    expect(
      applySourceEdits(SOURCE, [
        { old: 'save(partijColumns)', new: 'save(partijenColumns)' },
        { old: 'save(partijenColumns);', new: "save('$&');" },
        { old: 'const partijenColumns = 1;\n', new: '' },
      ]),
    ).toBe("save('$&');\ndraw();\ndraw();\n");
  });

  it('names the edit that does not match', () => {
    expect(() =>
      applySourceEdits(SOURCE, [
        { old: 'save(', new: 'store(' },
        { old: 'nergens', new: '' },
      ]),
    ).toThrow(/^Edit 2 of 2 \("nergens"\) is not in the source/);
  });

  it('names the edit that matches more than once, also when overlapping', () => {
    expect(() =>
      applySourceEdits(SOURCE, [{ old: 'draw();', new: '' }]),
    ).toThrow(/Edit 1 of 1 .* more than once/);
    expect(() => applySourceEdits('aaa', [{ old: 'aa', new: '' }])).toThrow(
      /more than once/,
    );
  });

  it('refuses an empty `old`', () => {
    expect(() => applySourceEdits(SOURCE, [{ old: '', new: 'x' }])).toThrow(
      /empty/,
    );
  });
});
