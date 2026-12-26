// @vitest-environment jsdom
// @wc-ignore-file
import { afterEach, beforeEach, expect, it } from 'vitest';
import { act, cleanup, renderHook } from '@testing-library/react';
import { Agent, JSCryptoProvider, Store, StoreContext } from '@tomic/react';
import type { ReactNode } from 'react';
import { getAllSkills, useSkillsConfig, type AgentSkill } from './skill';

const skill: AgentSkill = {
  meta: { id: 'own', name: 'own-skill', description: 'Mine' },
  content: '',
  references: [],
};
let store: Store;

async function someone() {
  const keys = await Agent.generateKeyPair();

  return new Agent(
    new JSCryptoProvider(keys.privateKey),
    `did:ad:agent:${keys.publicKey}`,
  );
}

beforeEach(() => {
  localStorage.clear();
  store = new Store({ connect: false });
  window.store = store;
});
afterEach(cleanup);

it('an own skill is for the account that made it, also for the AI tools', async () => {
  const [a, b] = [await someone(), await someone()];
  store.setAgent(a);
  const { result } = renderHook(useSkillsConfig, {
    wrapper: ({ children }: { children: ReactNode }) => (
      <StoreContext.Provider value={store}>{children}</StoreContext.Provider>
    ),
  });
  const names = () => getAllSkills().map(s => s.meta.name);

  act(() => result.current.saveUserSkills([skill]));
  expect(names()).toContain('own-skill');

  act(() => store.setAgent(b));
  expect(result.current.userSkills).toEqual([]);
  expect(names()).not.toContain('own-skill');

  act(() => store.setAgent(a));
  expect(result.current.userSkills).toEqual([skill]);
});
