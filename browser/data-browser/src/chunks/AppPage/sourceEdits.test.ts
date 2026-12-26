import { describe, expect, it } from 'vitest';
import { applySourceEdits } from './sourceEdits';

const SOURCE = `const partijenColumns = 1;
save(partijColumns);
draw();
draw();
`;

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
