// @vitest-environment jsdom
// @wc-ignore-file
import { asSchema, type ToolSet } from 'ai';
import { renderHook } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { Store, StoreContext } from '@tomic/react';
import prompt from './system-prompts/atomic-agent.md?raw';
import { fillAgentPrompt } from '../../embed/aiTools';
import { leanSchemas } from './briefSchema';

vi.mock('@hooks/useNavigateWithTransition', () => ({
  useNavigateWithTransition: () => vi.fn(),
}));
vi.mock('@hooks/useAddToOntology', () => ({ useAddToOntology: () => vi.fn() }));
vi.mock('@helpers/AppSettings', () => ({
  useSettings: () => ({ drive: 'did:ad:drive' }),
}));
vi.mock('./documentEditAgent', () => ({ useDocumentEditAgent: () => vi.fn() }));
vi.mock('../../hooks/useFavorites', () => ({
  useFavorites: () => [[], vi.fn(), vi.fn()],
}));
vi.mock('../../helpers/useCurrentSubject', () => ({
  useCurrentSubject: () => [undefined],
}));
vi.mock('../../hooks/useSavedDrives', () => ({ useSavedDrives: () => [[]] }));
vi.mock('@chunks/AppPage/AppVerifierContext', () => ({
  useAppVerifier: () => ({}),
}));

const { useAtomicMCPTools } = await import('./useAtomicTools');
const { withCodeMode } = await import('./codeMode');
const { findSkillByName, getSkillsSystemPromptPart, skillTools } =
  await import('./skills/skill');

function allTools(skills: boolean): ToolSet {
  const store = new Store({ connect: false });
  const { result } = renderHook(
    () =>
      useAtomicMCPTools({
        editModel: { id: 'm', provider: 'p' } as never,
        skills,
      }),
    {
      wrapper: ({ children }: React.PropsWithChildren) => (
        <StoreContext.Provider value={store}>{children}</StoreContext.Provider>
      ),
    },
  );
  const { read, write } = result.current.tools;

  return withCodeMode({
    ...read,
    ...write,
    ...(skills ? skillTools : {}),
  } as ToolSet);
}

async function size(tools: ToolSet): Promise<number> {
  const sizes = await Promise.all(
    Object.entries(tools).map(
      async ([name, { description, inputSchema }]) =>
        JSON.stringify({
          type: 'function',
          function: {
            name,
            description,
            parameters: await asSchema(inputSchema).jsonSchema,
          },
        }).length,
    ),
  );

  return sizes.reduce((sum, each) => sum + each, 0);
}

describe('what goes along with the first message', () => {
  // A local model has 65,536 tokens for this, the talk and the code it writes.
  // Over the limit? See whether another tool explains the same thing already
  // (`brief`), or whether it fits in a skill.
  it('stays short', async () => {
    const tools = allTools(true);
    const text = prompt.length + getSkillsSystemPromptPart().length;

    expect(text + (await size(tools))).toBeLessThan(76_000);
    expect(text + (await size(leanSchemas(tools)))).toBeLessThan(71_000);
  });

  it('says how a plugin is written, in a skill or else in the tool', () => {
    const guide = "`'local:<localId>'`";
    const skill = findSkillByName('plugins');

    expect(skill?.content).toContain(guide);
    expect(allTools(true).create_plugin.description).toContain('`plugins`');
    expect(allTools(true).create_plugin.description).not.toContain(guide);
    expect(allTools(false).create_plugin.description).toContain(guide);
    expect(allTools(false).create_plugin.description).not.toContain(
      'read_skill',
    );
  });

  it('starts the same whatever the time, the drive and what is in it', async () => {
    const fill = (at: string, drive: string) =>
      fillAgentPrompt(prompt, {
        now: new Date(at),
        drive,
        customClasses: async () => [drive],
        driveTree: async () => drive,
      });
    const one = await fill('2026-01-02T12:00:00Z', 'did:ad:one');
    const later = await fill('2026-01-02T12:03:00Z', 'did:ad:one');
    const other = await fill('2026-02-05T12:00:00Z', 'did:ad:two');
    const same = [...one].findIndex((char, at) => char !== other[at]);

    expect(later).toBe(one);
    expect(one).not.toContain('{{');
    expect(same / one.length).toBeGreaterThan(0.85);
  });
});
