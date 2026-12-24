import { useSyncExternalStore } from 'react';
import { sameAgent } from '@tomic/react';
import {
  askBlockPerson,
  askUnblockPerson,
  readBlockedPeople,
} from './hostActions';

/**
 * The agents this person blocked, as the app keeps them. Undefined without an
 * app that keeps such a list (the web app, an older app): then nobody is
 * blocked and nobody can be.
 */
let blocked: readonly string[] | undefined;

const listeners = new Set<() => void>();

const subscribe = (listener: () => void) => {
  listeners.add(listener);

  return () => void listeners.delete(listener);
};

/** Reads the list again: when comments open, and after a change here. */
export async function refreshBlockedPeople(): Promise<void> {
  const next = await readBlockedPeople();

  if (JSON.stringify(next) === JSON.stringify(blocked)) return;

  blocked = next;
  listeners.forEach(listener => listener());
}

/** Blocks `agent`, once the person agreed in the app's own dialog. */
export async function blockPerson(agent: string, name: string): Promise<void> {
  if (await askBlockPerson(agent, name)) await refreshBlockedPeople();
}

export async function unblockPerson(agent: string): Promise<void> {
  await askUnblockPerson(agent);
  await refreshBlockedPeople();
}

/** Whether the app can block people, and whether `agent` is blocked. */
export function useBlocked(agent: string | undefined): {
  canBlock: boolean;
  isBlocked: boolean;
} {
  const list = useSyncExternalStore(subscribe, () => blocked);

  return {
    canBlock: list !== undefined,
    isBlocked: !!agent && !!list?.some(other => sameAgent(other, agent)),
  };
}
