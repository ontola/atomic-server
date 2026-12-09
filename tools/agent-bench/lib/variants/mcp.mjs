// Variant A: the server's own typed MCP tools, discovered with tools/list and
// passed through unchanged, executed with tools/call as the acting agent. The
// `sh` tool is left out: it is the sh variant's whole interface (./sh.mjs).

import { McpClient } from '../atomic.mjs';
import { TODAY } from '../data.mjs';
import { truncate } from '../truncate.mjs';

/** About what an MCP client like Claude Code passes on before it cuts a result. */
export const MCP_CAP = 100_000;

export const mcpVariant = {
  name: 'mcp',
  actor: 'mcp',

  async prepare(ctx, { cap = MCP_CAP } = {}) {
    const client = new McpClient(ctx.server, ctx.actor.token);
    const listed = (await client.listTools()).filter(t => t.name !== 'sh');
    const tools = listed.map(t => ({ name: t.name, description: t.description ?? t.title ?? '', input_schema: t.inputSchema }));
    const names = tools.map(t => t.name);

    return {
      system: `You work in someone's Atomic Data workspace through the tools you have. Their workspace drive is ${ctx.drives.main}. Today is ${TODAY}. When you are done, answer them briefly.`,
      tools,
      capabilities: new Set([
        ...(names.some(n => /history|version|revert|undo/.test(n)) ? ['history'] : []),
        // Exports of installed apps are listed as `<interface>__<function>`.
        ...(names.some(n => n.includes('__')) ? ['exports'] : []),
      ]),
      async execute(call) {
        try {
          const { text, isError } = await client.callRaw(call.name, call.input ?? {});
          return { output: truncate(text, cap), isError };
        } catch (e) {
          return { output: `Error: ${e.message}`, isError: true };
        }
      },
      async close() {},
    };
  },
};
