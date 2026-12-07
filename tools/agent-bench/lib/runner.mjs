// Runs tasks through a variant and a model: seed, loop, check, record.

import { seed } from './seed.mjs';
import { variant } from './variants/index.mjs';
import { agentLoop, MAX_TURNS } from './loop.mjs';
import { fail } from './check.mjs';

const text = (v, ctx) => (typeof v === 'function' ? v(ctx) : v);

/** What a variant can do on this server: seeds once and asks it. */
export async function probeCapabilities({ variantName, server, cli, apps, sandbox }) {
  const v = variant(variantName);
  const ctx = await seed({ server, actor: v.actor, apps });
  const session = await v.prepare(ctx, { cli, sandbox });
  try {
    const caps = new Set(session.capabilities);
    // The bash side needs both a `call` command and an installed app.
    if (caps.has('exports') && !ctx.apps?.installation) caps.delete('exports');
    return { caps, seedMs: ctx.seedMs, appsError: ctx.apps?.error };
  } finally {
    await session.close();
  }
}

/** The prompt as the model gets it. Attached files are inline in the prompt for every variant; a shell also gets them as files. */
export function promptFor(task, ctx, files, hasWorkdir) {
  let prompt = text(task.prompt, ctx);
  const names = Object.keys(files);
  if (hasWorkdir && names.length) prompt += `\n\n(The same data is in your working directory as ${names.join(', ')}.)`;
  return prompt;
}

/** One task, one run. Never throws: failures become a failed record. */
export async function runOnce({ task, variantName, model, server, cli, apps, sandbox, run = 1, maxTurns = MAX_TURNS, tokenBudget = Infinity, onSeeded }) {
  const record = { task: task.id, group: task.group, run, pass: false, reason: '', turns: 0, calls: [], usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, wallMs: 0 };
  let session;
  try {
    const v = variant(variantName);
    const ctx = await seed({ server, actor: v.actor, setup: task.setup, apps });
    record.seedMs = ctx.seedMs;
    onSeeded?.(ctx);
    const files = task.files ? task.files(ctx) : {};
    session = await v.prepare(ctx, { cli, files, sandbox });
    const prompt = promptFor(task, ctx, files, !!session.workdir);
    const loop = await agentLoop({ model, session, prompt, maxTurns, tokenBudget });
    Object.assign(record, {
      turns: loop.turns, calls: loop.calls, usage: loop.usage, wallMs: loop.wallMs,
      stopReason: loop.stopReason, finalAnswer: loop.finalAnswer, transcript: loop.messages, prompt,
    });
    const verdict = loop.stopReason === 'max_turns'
      ? fail(`no answer within ${maxTurns} turns`)
      : loop.stopReason === 'token_budget'
      ? fail('stopped: the run\'s token budget (--max-total-tokens) is used up')
      : await task.check(ctx, loop.finalAnswer).catch(e => fail(`check crashed: ${e.message}`));
    record.pass = verdict.pass;
    record.reason = verdict.reason;
  } catch (e) {
    record.error = `${e.stack ?? e}${e.cause ? `\ncause: ${e.cause.code ?? ''} ${e.cause.message ?? e.cause}` : ''}`;
    record.reason = `harness error: ${e.message}`;
  } finally {
    await session?.close();
  }
  return record;
}
