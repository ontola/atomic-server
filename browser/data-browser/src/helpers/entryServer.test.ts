import { describe, expect, it } from 'vitest';
import { serverFromEntryUrl } from './entryServer';

describe('serverFromEntryUrl', () => {
  it('takes the server a drive link names', () => {
    expect(
      serverFromEntryUrl(
        'https://app.example/app/show?subject=x&server=https://node1.example/path',
      ),
    ).toBe('https://node1.example');
  });

  it('ignores a server that is not http(s)', () => {
    expect(
      serverFromEntryUrl('https://app.example/app/show?server=javascript:1'),
    ).toBeUndefined();
    expect(serverFromEntryUrl('https://app.example/app/show')).toBeUndefined();
  });

  it('never takes the MCP consent page`s authorization server', () => {
    expect(
      serverFromEntryUrl(
        'https://app.example/app/authorize-mcp?server=https://gateway.example&client_id=c',
      ),
    ).toBeUndefined();
    expect(
      serverFromEntryUrl(
        'https://app.example/app/authorize-mcp/?server=https://gateway.example',
      ),
    ).toBeUndefined();
  });
});
