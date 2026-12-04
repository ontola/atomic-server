// @wc-ignore-file
import { type Agent, createAuthentication } from '@tomic/lib';
import { managedFetch } from './api';

type Challenge = { nonce: string; challenge: string };

/** The proof the account service checks: the agent's signature over a fresh challenge. */
export type AgentProof = {
  nonce: string;
  timestamp: number;
  signature: string;
};

/**
 * Ask the account service for a challenge for `agent` and sign it, the same
 * proof a secret sign-in and a sign-up with an identity both send. Null when
 * the service refuses or answers something else.
 */
export async function signAgentChallenge(
  agent: Agent,
  subject: string,
): Promise<AgentProof | null> {
  const issued = await managedFetch('/auth/agent/challenge', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ agent_subject: subject }),
  });
  if (!issued.ok) return null;
  const challenge = (await issued.json()) as Partial<Challenge>;
  if (
    typeof challenge?.nonce !== 'string' ||
    typeof challenge.challenge !== 'string'
  )
    return null;

  const auth = await createAuthentication(challenge.challenge, agent);

  return {
    nonce: challenge.nonce,
    timestamp: auth['https://atomicdata.dev/properties/auth/timestamp'],
    signature: auth['https://atomicdata.dev/properties/auth/signature'],
  };
}
