import type { Transport } from '@modelcontextprotocol/sdk/shared/transport.js';
import {
  JSONRPCMessageSchema,
  type JSONRPCMessage,
} from '@modelcontextprotocol/sdk/types.js';
import type { MCPStdioServer } from '../../../chunks/AI/types';

/**
 * What the desktop app offers to run a local MCP server (`mcp_stdio_*` in
 * `desktop/src/mcp_stdio.rs`). It only moves lines: the child's stdout comes
 * back one line per event, and a line sent is written to its stdin.
 */
export interface StdioBackend {
  /**
   * Starts a server that is already in the app's list. There is deliberately no
   * way to pass a command: the app only runs what the person confirmed.
   * `run` labels this process so its events can be told from an older one's.
   */
  start(id: string, run: string): Promise<void>;
  send(run: string, line: string): Promise<void>;
  stop(run: string): Promise<void>;
  onLine(handler: (id: string, line: string) => void): Promise<() => void>;
  onExit(handler: (id: string) => void): Promise<() => void>;
}

/** The Tauri implementation. The API is imported when first used. */
export const tauriStdioBackend: StdioBackend = {
  async start(id, run) {
    const { invoke } = await import('@tauri-apps/api/core');

    await invoke('mcp_stdio_start', { id, run });
  },
  async send(run, line) {
    const { invoke } = await import('@tauri-apps/api/core');

    await invoke('mcp_stdio_send', { run, line });
  },
  async stop(run) {
    const { invoke } = await import('@tauri-apps/api/core');

    await invoke('mcp_stdio_stop', { run });
  },
  async onLine(handler) {
    const { listen } = await import('@tauri-apps/api/event');

    return listen<{ id: string; line: string }>('mcp-stdio-line', e =>
      handler(e.payload.id, e.payload.line),
    );
  },
  async onExit(handler) {
    const { listen } = await import('@tauri-apps/api/event');

    return listen<{ id: string }>('mcp-stdio-exit', e => handler(e.payload.id));
  },
};

/** One line of a stdio server's stdout as a JSON-RPC message, or undefined for a blank line. */
export const parseStdioLine = (line: string): JSONRPCMessage | undefined => {
  if (!line.trim()) {
    return undefined;
  }

  return JSONRPCMessageSchema.parse(JSON.parse(line));
};

/** Speaks MCP with a local program from the app's list, through the desktop app. */
export class StdioClientTransport implements Transport {
  onclose?: () => void;
  onerror?: (error: Error) => void;
  onmessage?: (message: JSONRPCMessage) => void;

  /**
   * Fresh for every start: the app answers a restart with the old process's
   * exit event, which must not close the new connection.
   */
  private readonly runId: string;
  private unlisten: Array<() => void> = [];
  private closed = false;

  constructor(
    private readonly server: Pick<MCPStdioServer, 'id'>,
    private readonly backend: StdioBackend = tauriStdioBackend,
  ) {
    this.runId = `${server.id}:${crypto.randomUUID()}`;
  }

  async start(): Promise<void> {
    this.unlisten = await Promise.all([
      this.backend.onLine(
        (id, line) => id === this.runId && this.receive(line),
      ),
      this.backend.onExit(id => id === this.runId && this.finish()),
    ]);

    try {
      await this.backend.start(this.server.id, this.runId);
    } catch (error) {
      this.release();
      throw error instanceof Error ? error : new Error(String(error));
    }
  }

  async send(message: JSONRPCMessage): Promise<void> {
    await this.backend.send(this.runId, JSON.stringify(message));
  }

  async close(): Promise<void> {
    if (this.closed) return;

    this.release();
    await this.backend.stop(this.runId).catch(() => undefined);
    this.onclose?.();
  }

  private receive(line: string) {
    try {
      const message = parseStdioLine(line);

      if (message) this.onmessage?.(message);
    } catch (error) {
      this.onerror?.(error instanceof Error ? error : new Error(String(error)));
    }
  }

  private finish() {
    if (this.closed) return;

    this.release();
    this.onclose?.();
  }

  private release() {
    this.closed = true;
    this.unlisten.forEach(stop => stop());
    this.unlisten = [];
  }
}
