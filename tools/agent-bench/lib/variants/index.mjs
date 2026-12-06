// The interfaces under test. A variant prepares a session for one task run:
//   { system, tools, execute(call) -> { output, isError }, capabilities, close() }
// `tools` are in Anthropic tool format. A third variant (an embedded shell)
// is one more file here exporting the same shape.

import { mcpVariant } from './mcp.mjs';
import { bashVariant } from './bash.mjs';

export const VARIANTS = { mcp: mcpVariant, bash: bashVariant };

export function variant(name) {
  const v = VARIANTS[name];
  if (!v) throw new Error(`Unknown variant ${name}; known: ${Object.keys(VARIANTS).join(', ')}`);
  return v;
}
