import { describe, expect, it } from 'vitest';
import { prettyPrintJson } from './prettyPrintJson';

describe('prettyPrintJson', () => {
  const body = '{"@id":"did:ad:x","https://a/name":"X","list":[1,2]}';

  it.each(['application/ad+json', 'application/json', 'application/ld+json'])(
    'indents %s',
    type => {
      expect(prettyPrintJson(body, type)).toBe(
        JSON.stringify(JSON.parse(body), null, 2),
      );
      expect(prettyPrintJson(body, type)).toContain('\n  "@id"');
    },
  );

  it('leaves Turtle alone', () => {
    expect(prettyPrintJson('<a> <b> "c" .', 'text/turtle')).toBe(
      '<a> <b> "c" .',
    );
  });

  it('leaves a body that is not valid JSON alone', () => {
    expect(prettyPrintJson('Not found', 'application/ad+json')).toBe(
      'Not found',
    );
  });
});
