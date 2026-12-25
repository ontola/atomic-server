import { expect, it } from 'vitest';
import { isAgentAddress, isAgentId } from './agentId';

it('only accepts complete agent IDs and keeps legacy URLs out of direct grants', () => {
  const key = 'a'.repeat(43);
  const url = 'https://example.com/agents/' + key;
  expect(isAgentAddress(url)).toBe(true);
  expect(isAgentId(url)).toBe(false);
  expect(isAgentAddress('atomic:agent:' + key)).toBe(true);
  expect(isAgentAddress('did:ad:agent:' + key)).toBe(true);
  expect(isAgentAddress('atomic:agent:unfinished')).toBe(false);
  expect(isAgentAddress('atomic:agent:' + key + '#comment')).toBe(false);
  expect(isAgentAddress('https://example.com/agents/%')).toBe(false);
});
