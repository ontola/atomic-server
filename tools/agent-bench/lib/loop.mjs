// The agent loop: ask the model, run its tool calls, feed the results back,
// until it answers without calling a tool or runs out of turns.

export const MAX_TURNS = 30;

export async function agentLoop({ model, session, prompt, maxTurns = MAX_TURNS }) {
  const messages = [{ role: 'user', content: prompt }];
  const calls = [];
  const usage = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
  let turns = 0;
  let finalAnswer = '';
  let stopReason = 'max_turns';
  const started = Date.now();

  while (turns < maxTurns) {
    turns++;
    const reply = await model.complete({ system: session.system, messages, tools: session.tools });
    for (const k of Object.keys(usage)) usage[k] += reply.usage[k] ?? 0;
    messages.push({ role: 'assistant', content: reply.content });

    if (reply.toolCalls.length === 0 || reply.stopReason === 'refusal' || reply.stopReason === 'max_tokens') {
      finalAnswer = reply.text;
      stopReason = reply.stopReason;
      break;
    }

    // Sequential on purpose: shell commands may depend on each other's files.
    const results = [];
    for (const call of reply.toolCalls) {
      const t = Date.now();
      const { output, isError } = await session.execute(call);
      calls.push({ name: call.name, ms: Date.now() - t, isError });
      results.push({ type: 'tool_result', tool_use_id: call.id, content: output, ...(isError ? { is_error: true } : {}) });
    }
    messages.push({ role: 'user', content: results });
  }

  return { messages, calls, usage, turns, finalAnswer, stopReason, wallMs: Date.now() - started };
}
