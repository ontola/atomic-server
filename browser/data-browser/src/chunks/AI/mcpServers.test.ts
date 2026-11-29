import { describe, expect, it } from 'vitest';
import type { MCPServer } from './types';
import {
  candidateToServer,
  describeServer,
  importableCandidates,
  type McpImportCandidate,
} from './mcpServers';

const fs: McpImportCandidate = {
  source: 'Claude Desktop',
  name: 'fs',
  command: 'npx',
  args: ['-y', 'fs'],
  env: { TOKEN: 'secret' },
};
const remote: McpImportCandidate = {
  source: 'Codex',
  name: 'docs',
  command: '',
  args: [],
  env: {},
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
  it('makes a stdio server and keeps the environment', () => {
    expect(candidateToServer(fs, 'id1')).toEqual({
      id: 'id1',
      name: 'fs',
      transport: 'stdio',
      command: 'npx',
      args: ['-y', 'fs'],
      env: { TOKEN: 'secret' },
    });
  });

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
    expect(describeServer(candidateToServer(fs, 'x'))).toBe('npx -y fs');
  });
});
