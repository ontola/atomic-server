import { describe, expect, it } from 'vitest';
import { core, type Resource } from '@tomic/react';
import { rankMentions } from '@tomic/resource-ui/helpers/mentionSearch';

describe('rankMentions', () => {
  const r = (subject: string, classes: string[] = []) =>
    ({
      subject,
      hasClasses: (...c: string[]) => c.every(x => classes.includes(x)),
    }) as unknown as Resource;

  const michiel = r('did:ad:agent:michiel');
  const ingh = r('did:ad:agent:ingh');
  const doc = r('did:ad:doc');
  const legacyAgent = r('https://example.com/agents/x', [core.classes.agent]);

  it('puts people before documents, each once', () => {
    const ranked = rankMentions([michiel], [doc, ingh, michiel, legacyAgent]);

    expect(ranked.map(x => [x.resource.subject, x.isPerson])).toEqual([
      ['did:ad:agent:michiel', true],
      ['did:ad:agent:ingh', true],
      ['https://example.com/agents/x', true],
      ['did:ad:doc', false],
    ]);
  });

  it('keeps the people in place when search hits arrive later', () => {
    const first = rankMentions([michiel], []).map(x => x.resource);
    const later = rankMentions([michiel], [doc]).map(x => x.resource);

    expect(later.slice(0, first.length)).toEqual(first);
  });
});
