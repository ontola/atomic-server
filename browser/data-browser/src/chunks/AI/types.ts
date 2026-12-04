import type { UIMessage } from 'ai';
import { AIProvider } from '@components/AI/aiContstants';

interface MCPServerBase {
  name: string;
  id: string;
}

/** A server reached over the network. */
export interface MCPRemoteServer extends MCPServerBase {
  url: string;
  transport: 'http' | 'sse';
  headers?: Record<string, string>;
}

/**
 * A program on this computer that speaks MCP over stdin/stdout, like the
 * `mcpServers` of Claude Desktop. The desktop app keeps the list and runs the
 * commands; the page only holds what it needs to show (never env values) and
 * starts one by id. It is arbitrary command execution, so only the app can add
 * one, after asking the person in a native dialog.
 */
export interface MCPStdioServer extends MCPServerBase {
  transport: 'stdio';
  command: string;
  args?: string[];
  envNames?: string[];
}

export type MCPServer = MCPRemoteServer | MCPStdioServer;

export interface AIAgent {
  id: string;
  name: string;
  description: string;
  systemPrompt: string;
  availableTools: string[];
  model?: AIModelIdentifier;
  canReadAtomicData: boolean;
  canWriteAtomicData: boolean;
  ragEnabled: boolean;
  skillsEnabled: boolean;
  temperature?: number;
  /** 0 disables auto-compact; otherwise compact when input tokens exceed this % of model context. */
  autoCompactThresholdPercent?: number;
}

export enum AIState {
  Generating,
  UsingTool,
  Stopped,
  SelectingAgent,
}

export type AIAtomicResourceMessageContext = {
  type: 'atomic-resource';
  id: string;
  subject: string;
};

export type AIMCPResourceMessageContext = {
  type: 'mcp-resource';
  id: string;
  uri: string;
  name: string;
  mimetype?: string;
  serverId: string;
};

export type AISkillMessageContext = {
  type: 'skill';
  id: string;
  name: string;
};

export type AIMessageContext =
  | AIAtomicResourceMessageContext
  | AIMCPResourceMessageContext
  | AISkillMessageContext;

export type MessageMetadata = {
  liveVoice?: boolean;
  userContext?: AIMessageContext[];
  serverContext?: string;
  inputTokensUsed?: number;
  /** Input tokens of the last model step: the context size, not the summed spend. */
  contextTokens?: number;
  outputTokensUsed?: number;
  /** Why the model stopped last: `stop`, `length` (ran out of tokens), `tool-calls`, ... */
  finishReason?: string;
  error?: string;
  isSummary?: boolean;
};

export type AtomicUIMessage = UIMessage<MessageMetadata>;

export function isMCPResource(
  context: AIMessageContext,
): context is AIMCPResourceMessageContext {
  return context.type === 'mcp-resource';
}

export function isAtomicResourceContext(
  context: AIMessageContext,
): context is AIAtomicResourceMessageContext {
  return context.type === 'atomic-resource';
}

export function isSkillContext(
  context: AIMessageContext,
): context is AISkillMessageContext {
  return context.type === 'skill';
}

export type AIModelIdentifier = {
  id: string;
  provider: AIProvider;
};
