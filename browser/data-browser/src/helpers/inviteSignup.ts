import { accountCreationTarget, type ManagedInfo } from './managedServer';

/** Carry only an invitation, never a caller-controlled redirect destination. */
export function inviteSignupUrl(
  info: ManagedInfo,
  token: string,
): string | undefined {
  const target = accountCreationTarget(info);
  if (target.kind !== 'portal') return;
  const url = new URL(target.url);
  url.searchParams.set('invite', token);

  return url.href;
}

export function resumeInviteUrl(token: string): string {
  return `/app/invite?${new URLSearchParams({ token, accept: 'true' })}`;
}

/**
 * The sign-in step for an invitee who already has an account on a server
 * without an account portal. The welcome flow returns to
 * {@link resumeInviteUrl} after signing in, so the invite is still accepted.
 */
export function inviteSignInUrl(token: string): string {
  return `/app/welcome?${new URLSearchParams({ invite: token })}`;
}
