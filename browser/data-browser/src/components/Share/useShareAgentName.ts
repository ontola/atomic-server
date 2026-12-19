import { agentPublicKey, core, useResource, useString } from '@tomic/react';

/** Unnamed agents should still be distinguishable in a narrow recipient list. */
export function useShareAgentName(subject: string) {
  const agent = useResource(subject, { allowIncomplete: true });
  const [name] = useString(agent, core.properties.name);
  const [shortname] = useString(agent, core.properties.shortname);
  const key = agentPublicKey(subject)?.replace(/=+$/, '');
  const label = name?.trim() || shortname?.trim();

  return label || (key ? `${key.slice(0, 5)}…${key.slice(-4)}` : agent.title);
}
