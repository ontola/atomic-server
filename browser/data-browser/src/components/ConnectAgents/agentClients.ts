/**
 * The agents the Connect dialog has steps for, and the text it copies. The
 * commands and the prompt are read by programs and models, never translated.
 */

/** The setup guide, written for a person and for an agent. */
export const CONNECT_AGENTS_GUIDE =
  'https://docs.atomicdata.dev/app/connect-ai-agents.html';

export type AgentClientId =
  | 'claude'
  | 'chatgpt'
  | 'claude-code'
  | 'codex'
  | 'cursor'
  | 'gemini'
  | 'other';

export interface AgentClient {
  id: AgentClientId;
  name: string;
  /**
   * Connects from the vendor's servers, so it needs a URL on the internet;
   * `localhost` and the desktop app's node are out of its reach.
   */
  cloud: boolean;
}

export const AGENT_CLIENTS: readonly AgentClient[] = [
  { id: 'claude', name: 'Claude', cloud: true },
  { id: 'chatgpt', name: 'ChatGPT', cloud: true },
  { id: 'claude-code', name: 'Claude Code', cloud: false },
  { id: 'codex', name: 'Codex', cloud: false },
  { id: 'cursor', name: 'Cursor', cloud: false },
  { id: 'gemini', name: 'Gemini CLI', cloud: false },
  { id: 'other', name: 'Other MCP client', cloud: false },
];

/** The MCP endpoint of the server at `origin`. */
export function mcpUrl(origin: string): string {
  return `${origin.replace(/\/+$/, '')}/mcp`;
}

/**
 * What to run or paste to add Atomic to `client`, or undefined when it is set
 * up in the client's own settings screen instead.
 */
export function setupCommand(
  client: AgentClientId,
  url: string,
): string | undefined {
  switch (client) {
    case 'claude-code':
      return `claude mcp add --transport http atomic ${url}`;
    case 'codex':
      return `codex mcp add atomic --url ${url}\ncodex mcp login atomic`;
    case 'gemini':
      return `gemini mcp add --transport http atomic ${url}`;
    case 'cursor':
      return JSON.stringify({ mcpServers: { atomic: { url } } }, null, 2);
    default:
      return undefined;
  }
}

/** A message to paste into the agent, which then sets itself up. */
export function setupPrompt(url: string): string {
  return /* @wc-ignore */ `Connect Atomic to this agent using the guide at ${CONNECT_AGENTS_GUIDE}. The MCP server is ${url}. Then start the sign-in so I can approve it in my browser.`;
}
