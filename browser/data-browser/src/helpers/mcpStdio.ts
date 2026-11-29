import type { MCPStdioServer } from '../chunks/AI/types';

/** What the app tells the page about a saved local server. Never the env values. */
interface StdioServerInfo {
  id: string;
  name: string;
  command: string;
  args: string[];
  env_names: string[];
}

export interface NewStdioServer {
  /** An existing id changes that entry; without one a new entry is added. */
  id?: string;
  name: string;
  command: string;
  args: string[];
  /** For an existing entry, an empty value keeps the saved one. */
  env: Record<string, string>;
}

/**
 * The list of local MCP servers lives in the desktop app, not in the page: a
 * server is a command to run, and only the app may decide that. Adding or
 * changing one makes the app ask the person in a native dialog, so these calls
 * resolve with nothing added when they decline.
 */
const call = async <T>(
  command: string,
  args?: Record<string, unknown>,
): Promise<T> => {
  const { invoke } = await import('@tauri-apps/api/core');

  return invoke<T>(command, args);
};

const toServer = (info: StdioServerInfo): MCPStdioServer => ({
  id: info.id,
  name: info.name,
  transport: 'stdio',
  command: info.command,
  args: info.args,
  envNames: info.env_names,
});

export const listStdioServers = async (): Promise<MCPStdioServer[]> =>
  (await call<StdioServerInfo[]>('mcp_stdio_list')).map(toServer);

export const addStdioServer = async (
  server: NewStdioServer,
): Promise<MCPStdioServer | undefined> => {
  const added = await call<StdioServerInfo | null>('mcp_stdio_add', {
    ...server,
  });

  return added ? toServer(added) : undefined;
};

/** One confirmation for all of them. Empty when the person declines. */
export const addStdioServers = async (
  servers: NewStdioServer[],
): Promise<MCPStdioServer[]> =>
  (await call<StdioServerInfo[]>('mcp_stdio_add_many', { servers })).map(
    toServer,
  );

export const removeStdioServer = (id: string): Promise<void> =>
  call('mcp_stdio_remove', { id });
