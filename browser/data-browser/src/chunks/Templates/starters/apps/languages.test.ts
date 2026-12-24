import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { expect, it } from 'vitest';
// @ts-expect-error Generated, plain JS.
import { locales } from '@tomic/resource-ui/locales/data.js';

it.each(['checkin', 'flashcards', 'weekmenu'])(
  '%s says everything in every language of the app',
  name => {
    const source = readFileSync(resolve(__dirname, `${name}.js`), 'utf8');
    const [, text] = source.match(/^const TEXT = (\{.*?^\});$/ms)!;
    const languages = new Function(`return ${text}`)();

    expect(Object.keys(languages).sort()).toEqual([...locales].sort());
    for (const words of Object.values<object>(languages))
      expect(Object.keys(words)).toEqual(Object.keys(languages.en));
  },
);
