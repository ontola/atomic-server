import { describe, expect, it } from 'vitest';
import {
  AGENT_CLIENTS,
  CONNECT_AGENTS_GUIDE,
  mcpUrl,
  setupCommand,
  setupPrompt,
} from './agentClients';

const url = 'https://example.com/mcp';

describe('agentClients', () => {
  it('builds the endpoint from an origin with or without a slash', () => {
    expect(mcpUrl('https://example.com')).toBe(url);
    expect(mcpUrl('https://example.com/')).toBe(url);
  });

  it('gives every command-line client a command with the URL', () => {
    for (const id of ['claude-code', 'codex', 'gemini'] as const) {
      expect(setupCommand(id, url)).toContain(url);
    }

    expect(setupCommand('codex', url)).toContain('codex mcp login atomic');
  });

  it('gives Cursor a remote mcpServers entry', () => {
    expect(JSON.parse(setupCommand('cursor', url)!)).toEqual({
      mcpServers: { atomic: { url } },
    });
  });

  it('leaves clients that are set up in their own settings without a command', () => {
    for (const id of ['claude', 'chatgpt', 'other'] as const) {
      expect(setupCommand(id, url)).toBeUndefined();
    }
  });

  it('only marks the chat apps as connecting from the internet', () => {
    expect(AGENT_CLIENTS.filter(c => c.cloud).map(c => c.id)).toEqual([
      'claude',
      'chatgpt',
    ]);
  });

  it('points the prompt at the guide and the server', () => {
    expect(setupPrompt(url)).toContain(CONNECT_AGENTS_GUIDE);
    expect(setupPrompt(url)).toContain(url);
  });
});
