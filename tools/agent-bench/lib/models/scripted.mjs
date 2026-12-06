// A mock model that replays a fixed list of steps. Used by the tests to drive
// the real loop, variants and checks against a real server without an API key.
//
// A step is { calls: [{ name, input }] } (one model turn with tool calls) or
// { text } (the final answer). A step may also be a function of the previous
// tool outputs, returning such an object. `steps` may itself be a function
// returning the list, called on the first turn (after seeding, so a test can
// use the seeded subjects).

export function scriptedModel(steps, { name = 'scripted' } = {}) {
  let i = 0;
  let last = [];
  return {
    name,
    async complete({ messages }) {
      if (typeof steps === 'function') steps = await steps();
      // The tool results of the previous turn, for steps that depend on them.
      const prev = messages.at(-1);
      last = Array.isArray(prev?.content) ? prev.content.filter(b => b.type === 'tool_result').map(b => b.content) : [];
      let step = steps[i++] ?? { text: '' };
      if (typeof step === 'function') step = await step(last);
      const calls = (step.calls ?? []).map((c, n) => ({ id: `call_${i}_${n}`, name: c.name, input: c.input }));
      const content = [
        ...(step.text !== undefined ? [{ type: 'text', text: step.text }] : []),
        ...calls.map(c => ({ type: 'tool_use', id: c.id, name: c.name, input: c.input })),
      ];
      return {
        content,
        text: step.text ?? '',
        toolCalls: calls,
        stopReason: calls.length ? 'tool_use' : 'end_turn',
        // Fixed, so metrics in tests are predictable.
        usage: { input: 100, output: 10, cacheRead: 0, cacheWrite: 0 },
      };
    },
  };
}
