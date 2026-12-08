// The interfaces under test. A variant prepares a session for one task run:
//   { system, tools, execute(call) -> { output, isError }, capabilities, close() }
// `tools` are in Anthropic tool format.

import { mcpVariant } from './mcp.mjs';
import { bashVariant } from './bash.mjs';
import { shVariant } from './sh.mjs';

export const VARIANTS = { mcp: mcpVariant, bash: bashVariant, sh: shVariant };

export function variant(name) {
  const v = VARIANTS[name];
  if (!v) throw new Error(`Unknown variant ${name}; known: ${Object.keys(VARIANTS).join(', ')}`);
  return v;
}
