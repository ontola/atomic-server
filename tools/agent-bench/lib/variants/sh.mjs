// Variant C: the server's one `sh` MCP tool, the shell that lives in
// atomic_lib. Same commands as the bash variant, but the script runs inside
// the server as the acting agent: no process, no file system and no sandbox
// to set up. The tool's description is the server's own and is passed on
// unchanged, so the benchmark measures what a client would get.

import { McpClient } from '../atomic.mjs';
import { TODAY } from '../data.mjs';
import { truncate } from '../truncate.mjs';
import { BASH_CAP } from './bash.mjs';

export const SH_TOOL = 'sh';
/** Where the shell's relative paths are: task files are written there. */
export const SH_WORKDIR = '/work';

/** A here-document that writes `content` to `name`, with a delimiter the content does not hold. */
export function heredoc(name, content) {
  let delimiter = 'ATOMIC_BENCH_EOF';
  while (content.split('\n').includes(delimiter)) delimiter += '_';
  return `cat > '${name.replace(/'/g, `'\\''`)}' <<'${delimiter}'\n${content}${content.endsWith('\n') ? '' : '\n'}${delimiter}`;
}

/** The exit code a tool result ends with; 0 when it names none. */
export function exitCodeOf(text) {
  const m = /\[exit code: (-?\d+)\]\s*$/.exec(text);
  return m ? Number(m[1]) : 0;
}

/** A model reads this: never translated. */
export function shSystemPrompt(ctx) {
  return `You work in someone's Atomic Data workspace through one tool, sh: a shell inside the workspace. Their workspace drive is ${ctx.drives.main}. Today is ${TODAY}. When you are done, answer them briefly.`;
}

export const shVariant = {
  name: 'sh',
  actor: 'mcp',

  async prepare(ctx, { files = {}, cap = BASH_CAP } = {}) {
    const client = new McpClient(ctx.server, ctx.actor.token);
    const listed = await client.listTools();
    const tool = listed.find(t => t.name === SH_TOOL);
    if (!tool) throw new Error('This server has no `sh` MCP tool; the sh variant needs a server built with it');
    const description = tool.description ?? '';

    // The shell keeps scratch files per connection, so the task's files are
    // written once, before the model's first call.
    for (const [name, content] of Object.entries(files)) {
      const { text, isError } = await client.callRaw(SH_TOOL, { script: heredoc(name, content) });
      if (isError || exitCodeOf(text) !== 0) throw new Error(`Could not put ${name} in the shell: ${text}`);
    }

    return {
      system: shSystemPrompt(ctx),
      tools: [{ name: tool.name, description, input_schema: tool.inputSchema }],
      capabilities: new Set([
        ...(/^\s*log /m.test(description) && /\brevert\b/.test(description) ? ['history'] : []),
        ...(/^\s*call /m.test(description) ? ['exports'] : []),
      ]),
      workdir: SH_WORKDIR,
      async execute(call) {
        const script = call.input?.script;
        if (typeof script !== 'string') return { output: 'Error: give a `script` string', isError: true };
        try {
          const { text, isError } = await client.callRaw(SH_TOOL, { script });
          return { output: truncate(text, cap), isError: isError || exitCodeOf(text) !== 0 };
        } catch (e) {
          return { output: `Error: ${e.message}`, isError: true };
        }
      },
      async close() {},
    };
  },
};
