import { describe, expect, it } from 'vitest';
import type { MCPServer } from './types';
import {
  candidateToServer,
  describeServer,
  importableCandidates,
  type McpImportCandidate,
} from './mcpServers';

const fs: McpImportCandidate = {
  id: 'Claude Desktop:fs',
  source: 'Claude Desktop',
  name: 'fs',
  command: 'npx',
  args: ['-y', 'fs'],
  env_names: ['TOKEN'],
};
const remote: McpImportCandidate = {
  id: 'Codex:docs',
  source: 'Codex',
  name: 'docs',
  command: '',
  args: [],
  env_names: [],
  url: 'https://example.com/mcp',
};

describe('importableCandidates', () => {
  it('skips servers that are already added and anything named atomic', () => {
    const existing: MCPServer[] = [
      {
        id: '1',
        name: 'mine',
        transport: 'stdio',
        command: 'npx',
        args: ['-y', 'fs'],
      },
    ];
    const atomic = { ...fs, name: 'Atomic', args: ['other'] };
    const bridge = {
      ...fs,
      name: 'x',
      command: 'npx',
      args: ['-y', '@tomic/mcp', 'atomic'],
    };

    expect(
      importableCandidates([fs, remote, atomic, bridge], existing),
    ).toEqual([remote]);
  });
});

describe('candidateToServer', () => {
  it('makes an http server from a url', () => {
    expect(candidateToServer(remote, 'id2')).toEqual({
      id: 'id2',
      name: 'docs',
      url: 'https://example.com/mcp',
      transport: 'http',
    });
  });
});

describe('describeServer', () => {
  it('shows the exact command for stdio', () => {
    expect(
      describeServer({
        id: 'x',
        name: 'fs',
        transport: 'stdio',
        command: 'npx',
        args: ['-y', 'fs'],
      }),
    ).toBe('npx -y fs');
  });
});
