// @vitest-environment jsdom
import { describe, it, expect, beforeEach } from 'vitest';
import {
  addRecentResource,
  getRecentResources,
  recentResourcesKey,
  removeRecentResource,
  repeatedOpens,
  clearResourceOpens,
} from './recentResources';

const AGENT = 'did:ad:agent:a';
const DRIVE = 'did:ad:drive:one';
const OTHER_DRIVE = 'did:ad:drive:two';

describe('recentResources', () => {
  beforeEach(() => {
    window.localStorage.clear();
  });

  it('lists opened resources most recent first, without duplicates', () => {
    addRecentResource(AGENT, DRIVE, 'did:ad:resource:a');
    addRecentResource(AGENT, DRIVE, 'did:ad:resource:b');
    addRecentResource(AGENT, DRIVE, 'did:ad:resource:a');

    expect(getRecentResources(AGENT, DRIVE)).toEqual([
      'did:ad:resource:a',
      'did:ad:resource:b',
    ]);
  });

  it('keeps drives apart and leaves the drive itself out', () => {
    addRecentResource(AGENT, DRIVE, DRIVE);
    addRecentResource(AGENT, DRIVE, 'did:ad:resource:a');
    addRecentResource(AGENT, OTHER_DRIVE, 'did:ad:resource:b');

    expect(getRecentResources(AGENT, DRIVE)).toEqual(['did:ad:resource:a']);
    expect(getRecentResources(AGENT, OTHER_DRIVE)).toEqual([
      'did:ad:resource:b',
    ]);
  });

  it('caps the list', () => {
    for (let i = 0; i < 30; i++) {
      addRecentResource(AGENT, DRIVE, `did:ad:resource:${i}`);
    }

    expect(getRecentResources(AGENT, DRIVE)).toHaveLength(20);
    expect(getRecentResources(AGENT, DRIVE)[0]).toBe('did:ad:resource:29');
  });

  it('forgets a removed resource, in that drive only', () => {
    addRecentResource(AGENT, DRIVE, 'did:ad:resource:a');
    addRecentResource(AGENT, DRIVE, 'did:ad:resource:b');
    addRecentResource(AGENT, OTHER_DRIVE, 'did:ad:resource:a');

    removeRecentResource(AGENT, DRIVE, 'did:ad:resource:a');
    removeRecentResource(AGENT, DRIVE, 'did:ad:resource:unknown');

    expect(getRecentResources(AGENT, DRIVE)).toEqual(['did:ad:resource:b']);
    expect(getRecentResources(AGENT, OTHER_DRIVE)).toEqual([
      'did:ad:resource:a',
    ]);
  });

  it('survives corrupt storage', () => {
    window.localStorage.setItem(recentResourcesKey(AGENT), '[not json');

    expect(getRecentResources(AGENT, DRIVE)).toEqual([]);
    addRecentResource(AGENT, DRIVE, 'did:ad:resource:a');
    expect(getRecentResources(AGENT, DRIVE)).toEqual(['did:ad:resource:a']);
  });

  it('does not show one identity what another opened', () => {
    addRecentResource(AGENT, DRIVE, 'did:ad:resource:a');

    expect(getRecentResources('did:ad:agent:b', DRIVE)).toEqual([]);
    expect(getRecentResources(undefined, DRIVE)).toEqual([]);
  });

  it('writes nothing without an agent', () => {
    addRecentResource(undefined, DRIVE, 'did:ad:resource:a');
    removeRecentResource(undefined, DRIVE, 'did:ad:resource:a');

    expect(window.localStorage.length).toBe(0);
  });

  it('counts repeated navigations per identity, ignoring aliases, reloads and query URLs', () => {
    const visit = (id: string) => addRecentResource(AGENT, DRIVE, id);
    visit('atomic:a');
    visit('did:ad:a');
    visit(DRIVE);
    visit('https://example.com/query?term=private');
    visit('atomic:a');
    expect(repeatedOpens(AGENT).size).toBe(0);

    visit('atomic:b');
    visit('atomic:a');
    expect([...repeatedOpens(AGENT)]).toEqual([['atomic:a', 2]]);
    expect(repeatedOpens('atomic:agent:b').size).toBe(0);
    expect(repeatedOpens(undefined).size).toBe(0);
    removeRecentResource(AGENT, DRIVE, 'did:ad:a');
    expect(repeatedOpens(AGENT).size).toBe(0);
  });

  it('ages out old opens and can forget the current account', () => {
    for (const id of [
      'a',
      'b',
      'a',
      ...Array.from({ length: 100 }, (_, i) => i),
      'x',
      'y',
      'x',
    ]) {
      addRecentResource(AGENT, DRIVE, 'atomic:' + id);
    }

    expect([...repeatedOpens(AGENT)]).toEqual([['atomic:x', 2]]);
    clearResourceOpens(AGENT);
    expect(repeatedOpens(AGENT).size).toBe(0);
  });
});
