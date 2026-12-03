import type { MCPRemoteServer, MCPServer } from './types';

/**
 * A server found in another local agent's config (see `mcp_import_candidates`).
 * Env values are secrets and stay in the app: only their names come here.
 */
export interface McpImportCandidate {
  /** Opaque: handed back to `mcp_import`. */
  id: string;
  /** Which app's config it came from, e.g. "Claude Desktop". */
  source: string;
  name: string;
  /** Empty for a server that is reached by `url`. */
  command: string;
  args: string[];
  env_names: string[];
  url?: string | null;
}

/** The exact command line of a stdio server, as shown to the person. */
export const commandLine = (server: {
  command: string;
  args?: string[];
}): string => [server.command, ...(server.args ?? [])].join(' ');

/** What the list shows under a server's name. */
export const describeServer = (server: MCPServer): string =>
  server.transport === 'stdio' ? commandLine(server) : server.url;

const looksLikeAtomic = (name: string) => /atomic/i.test(name);

const sameServer = (server: MCPServer, c: McpImportCandidate) =>
  server.transport === 'stdio'
    ? !c.url &&
      server.command === c.command &&
      (server.args ?? []).join('\0') === c.args.join('\0')
    : !!c.url && server.url === c.url;

/**
 * The candidates worth offering: not already added, and not Atomic itself
 * (this app already reaches its own data).
 */
export const importableCandidates = (
  candidates: McpImportCandidate[],
  existing: MCPServer[],
): McpImportCandidate[] =>
  candidates.filter(
    c =>
      !looksLikeAtomic(c.name) &&
      !(c.command && looksLikeAtomic(commandLine(c))) &&
      !existing.some(server => sameServer(server, c)),
  );

/** A candidate that is reached by URL. Command ones go through the desktop app instead. */
export const candidateToServer = (
  c: McpImportCandidate,
  id: string = crypto.randomUUID(),
): MCPRemoteServer => ({
  id,
  name: c.name,
  url: c.url ?? '',
  transport: 'http',
});
