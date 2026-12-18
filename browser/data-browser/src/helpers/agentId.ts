import {
  agentPublicKey,
  currentAgentSubject,
  isAgentSubject,
} from '@tomic/react';

/** Require a complete 32-byte public key, not a prefix or a link into a profile. */
export function isAgentId(value: string) {
  return (
    isAgentSubject(value) &&
    !/[?#]/.test(value) &&
    /^[A-Za-z0-9_+/-]{43}=?$/.test(agentPublicKey(value) ?? '')
  );
}

/** A pasted identifier can also be a pre-DID profile URL. */
export function isAgentAddress(value: string) {
  try {
    return isAgentId(currentAgentSubject(value));
  } catch {
    // Malformed percent encoding in a pasted URL.
    return false;
  }
}
