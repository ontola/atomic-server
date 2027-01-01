// @wc-ignore-file
import { useCurrentAgent } from '@tomic/react';
import {
  setLocalStorageValue,
  useLocalStorage,
  type SetLocalStorageValue,
} from '@tomic/resource-ui/hooks/useLocalStorage';
import { agentKey } from './verifyAgentSecret';

/**
 * AI settings that are a credential or act for a person: one account on this
 * device must not use another one's key or tools. Display and model
 * preferences stay per browser.
 */
const SETTINGS = [
  'atomic.ai.openrouter-api-key',
  'atomic.ai.mcpServers',
  'atomic.ai.user-skills',
  'atomic.ai.agents',
] as const;

export type AgentSetting = (typeof SETTINGS)[number];

/** Without an agent: the name alone, which also held the value for the whole
 * browser before these settings were per agent. */
export const agentSettingKey = (setting: AgentSetting, agent?: string) =>
  agent ? `${setting}:${agentKey(agent)}` : setting;

/** `useLocalStorage` for a setting of the agent in use. */
export function useAgentSetting<T>(
  setting: AgentSetting,
  initialValue: T,
): [T, SetLocalStorageValue<T>] {
  const [agent] = useCurrentAgent();

  return useLocalStorage(
    agentSettingKey(setting, agent?.subject),
    initialValue,
  );
}

/**
 * Give `agent` what was set while nobody was signed in, or before these
 * settings were per agent. Moved, so no later account gets it.
 */
export function claimSignedOutSettings(agent: string): void {
  copySettings(undefined, agent);
}

/** Give the settings of the guest `from` to the account that replaces it. The
 * guest keeps its own, like its drives. */
export function carryGuestSettings(from: string, to: string): void {
  copySettings(from, to);
}

function copySettings(from: string | undefined, to: string): void {
  try {
    for (const setting of SETTINGS) {
      const source = agentSettingKey(setting, from);
      const target = agentSettingKey(setting, to);
      const found = read(source);

      if (found !== undefined) {
        const value = merge(read(target), found);
        setLocalStorageValue(target, value);
        // Full storage: keep the only copy.
        if (localStorage.getItem(target) !== JSON.stringify(value)) continue;
      }

      if (!from) localStorage.removeItem(source);
    }
  } catch (e) {
    console.warn('[account] the AI settings could not be moved:', e);
  }
}

function read(key: string): unknown {
  try {
    return JSON.parse(localStorage.getItem(key) ?? 'null') ?? undefined;
  } catch {
    // A cleared setting is stored as the word `undefined`.
    return undefined;
  }
}

/** What the account has wins; list entries it does not have are added. */
function merge(own: unknown, added: unknown): unknown {
  if (!Array.isArray(own) || !Array.isArray(added)) return own ?? added;
  const idOf = (entry: { id?: string; meta?: { id: string } }) =>
    entry.id ?? entry.meta?.id;
  const known = new Set(own.map(idOf));

  return [...own, ...added.filter(entry => !known.has(idOf(entry)))];
}
