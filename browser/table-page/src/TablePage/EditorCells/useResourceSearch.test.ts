import { describe, expect, it } from 'vitest';
import { agentChoices, pastedSubject } from './useResourceSearch.js';

describe('pastedSubject', () => {
  it('accepts atomic: and did:ad: subjects', () => {
    const agent = 'atomic:agent:JaeewcPFRve6aYf9afTptbrvDhAwjyK8L2pnRkR8mVA';

    expect(pastedSubject(agent)).toBe(agent);
    expect(pastedSubject(` ${agent} `)).toBe(agent);
    expect(pastedSubject('did:ad:agent:abc')).toBe('did:ad:agent:abc');
  });

  it('accepts http(s) URLs', () => {
    expect(pastedSubject('https://example.com/a')).toBe(
      'https://example.com/a',
    );
  });

  it('ignores plain search text', () => {
    expect(pastedSubject('joep')).toBeUndefined();
    expect(pastedSubject('atomic design')).toBeUndefined();
    expect(pastedSubject('')).toBeUndefined();
  });
});

describe('agentChoices', () => {
  const publicAgent = 'https://atomicdata.dev/agents/publicAgent';

  it('offers me first, then the drive members, once each', () => {
    expect(
      agentChoices(
        'did:ad:agent:me',
        ['did:ad:agent:sanne', 'did:ad:agent:me'],
        ['did:ad:agent:polle', 'did:ad:agent:sanne'],
      ),
    ).toEqual(['did:ad:agent:me', 'did:ad:agent:sanne', 'did:ad:agent:polle']);
  });

  it('leaves out the public agent', () => {
    expect(
      agentChoices(undefined, [], [publicAgent, 'did:ad:agent:a']),
    ).toEqual(['did:ad:agent:a']);
  });
});
