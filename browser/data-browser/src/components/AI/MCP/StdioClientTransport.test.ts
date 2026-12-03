import { describe, expect, it, vi } from 'vitest';
import type { JSONRPCMessage } from '@modelcontextprotocol/sdk/types.js';
import {
  parseStdioLine,
  StdioClientTransport,
  type StdioBackend,
} from './StdioClientTransport';

const server = {
  id: 's1',
  name: 'fs',
  transport: 'stdio' as const,
  command: 'npx',
  args: ['-y', 'x'],
  envNames: ['A'],
};

function fakeBackend() {
  let line: (id: string, line: string) => void = () => undefined;
  let exit: (id: string) => void = () => undefined;
  const backend: StdioBackend = {
    start: vi.fn(async () => undefined),
    send: vi.fn(async () => undefined),
    stop: vi.fn(async () => undefined),
    onLine: async h => {
      line = h;

      return () => {
        line = () => undefined;
      };
    },
    onExit: async h => {
      exit = h;

      return () => {
        exit = () => undefined;
      };
    },
  };

  return {
    backend,
    line: (id: string, l: string) => line(id, l),
    exit: (id: string) => exit(id),
  };
}

const ping: JSONRPCMessage = { jsonrpc: '2.0', id: 1, method: 'ping' };

describe('parseStdioLine', () => {
  it('parses a JSON-RPC line and skips blank ones', () => {
    expect(parseStdioLine(JSON.stringify(ping))).toEqual(ping);
    expect(parseStdioLine('  ')).toBeUndefined();
  });

  it('rejects log noise on stdout', () => {
    expect(() => parseStdioLine('Server started')).toThrow();
  });
});

describe('StdioClientTransport', () => {
  it('starts the command, sends lines and delivers replies for its own run only', async () => {
    const { backend, line } = fakeBackend();
    const transport = new StdioClientTransport(server, backend);
    const received: JSONRPCMessage[] = [];

    transport.onmessage = m => received.push(m);
    await transport.start();

    const startArgs = vi.mocked(backend.start).mock.calls[0];
    const runId = startArgs[1];

    // Only the id of a saved server: the page cannot hand over a command.
    expect(startArgs).toHaveLength(2);
    expect(startArgs[0]).toBe('s1');
    expect(runId.startsWith('s1:')).toBe(true);

    await transport.send(ping);
    expect(backend.send).toHaveBeenCalledWith(runId, JSON.stringify(ping));

    line('other:run', JSON.stringify(ping));
    expect(received).toEqual([]);
    line(runId, JSON.stringify(ping));
    expect(received).toEqual([ping]);
  });

  it('reports bad lines as errors and keeps going', async () => {
    const { backend, line } = fakeBackend();
    const transport = new StdioClientTransport(server, backend);
    const onerror = vi.fn();

    transport.onerror = onerror;
    await transport.start();
    line(vi.mocked(backend.start).mock.calls[0][1], 'not json');
    expect(onerror).toHaveBeenCalledOnce();
  });

  it('closes when the process exits, and stops it on close', async () => {
    const { backend, exit } = fakeBackend();
    const transport = new StdioClientTransport(server, backend);
    const onclose = vi.fn();

    transport.onclose = onclose;
    await transport.start();
    exit(vi.mocked(backend.start).mock.calls[0][1]);
    expect(onclose).toHaveBeenCalledOnce();

    const again = new StdioClientTransport(server, backend);

    again.onclose = onclose;
    await again.start();
    await again.close();
    expect(backend.stop).toHaveBeenCalledOnce();
    expect(onclose).toHaveBeenCalledTimes(2);
  });

  it('throws when the app cannot start the command', async () => {
    const { backend } = fakeBackend();

    vi.mocked(backend.start).mockRejectedValue('Could not start `npx`');

    await expect(
      new StdioClientTransport(server, backend).start(),
    ).rejects.toThrow('Could not start `npx`');
  });
});
