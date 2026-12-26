// @wc-ignore-file
import { useSyncExternalStore } from 'react';
import { useCurrentAgent } from '@tomic/react';
import {
  isAccountSignInRunning,
  onAccountSignInRunning,
} from '@helpers/managed/agentSession';
import { hasManagedApi, onManagedApiChanged } from '@helpers/managed/api';
import {
  onManagedBindingChanged,
  readManagedAccountBinding,
} from '@helpers/managed/binding';
import { isDeviceLinked } from '@helpers/managed/deviceLink';
import { sameAgent } from '@helpers/managed/recovery';
import {
  accountAddress,
  getManagedAccount,
  onManagedLogout,
  onManagedSessionChanged,
  type ManagedAccount,
} from '@helpers/managed/session';
import { pickAccountAddress } from '../components/SideBar/accountRowName';

/**
 * What the app knows about the account of the identity in use. The one answer
 * behind the account row, the profile, the Sync page and everything else that
 * depends on an account, so no two places can say something different.
 *
 * - `checking`: the service has not answered yet, or a sign-in is under way.
 * - `signed-in`: there is a session, with `account`.
 * - `needs-sign-in`: this device knows the account, but there is no session.
 *   Never call this signed in.
 * - `unreachable`: the service gave no answer. Never call this signed out.
 * - `none`: no account is known here.
 */
export type AccountState = {
  /** The address to show, never an `acct_` id. */
  address?: string;
  /**
   * There is an account here: a session, or one this device remembers for this
   * identity. Answers "is there something left to register?", never "is the
   * key safe?" (see `isIdentityBackedUp`).
   */
  linked: boolean;
  /**
   * The account took this very identity over. A session alone does not show
   * that: the account can be about to, or belong to another identity.
   */
  adopted: boolean;
} & (
  | { status: 'signed-in'; account: ManagedAccount }
  | { status: 'checking' | 'needs-sign-in' | 'unreachable' | 'none' }
);

type Answer = 'checking' | 'none' | 'unreachable' | ManagedAccount;

interface Known {
  answer: Answer;
  signingIn: boolean;
  deviceLinked: boolean;
  boundAgent?: string;
  boundEmail?: string;
}

// One answer for the whole page: every reader sees the same one, and changes
// at the same moment.
let answer: Answer = 'checking';
let latestCheck = 0;
let known: Known | undefined;
let stopFollowing: (() => void) | undefined;
const readers = new Set<() => void>();

const notify = () => readers.forEach(reader => reader());

function check(): void {
  const mine = ++latestCheck;

  const settle = (next: Answer) => {
    if (mine !== latestCheck) return;
    answer = next;
    notify();
  };

  // Nobody to ask: a self-hosted app, or a service no flow has needed yet.
  if (!hasManagedApi()) return settle('none');

  getManagedAccount().then(
    account => settle(account ?? 'none'),
    () => settle('unreachable'),
  );
}

function follow(): () => void {
  const offs = [
    onManagedSessionChanged(check),
    onManagedLogout(check),
    onManagedApiChanged(check),
    onManagedBindingChanged(notify),
    onAccountSignInRunning(notify),
  ];
  // `storage`: another tab can link or adopt (the email link opens in one).
  const events = ['focus', 'online', 'storage'];
  events.forEach(event => window.addEventListener(event, check));

  return () => {
    offs.forEach(off => off());
    events.forEach(event => window.removeEventListener(event, check));
    latestCheck++;
    answer = 'checking';
  };
}

function subscribe(reader: () => void): () => void {
  readers.add(reader);
  stopFollowing ??= follow();
  // Opening a page that shows the account asks again; the answer is cached
  // for a while, so this is rarely a request.
  check();

  return () => {
    readers.delete(reader);
    if (readers.size) return;
    stopFollowing?.();
    stopFollowing = undefined;
  };
}

function read(): Known {
  const binding = readManagedAccountBinding();
  const next: Known = {
    answer,
    signingIn: isAccountSignInRunning(),
    deviceLinked: isDeviceLinked(),
    boundAgent: binding?.expected_agent_subject,
    boundEmail: binding?.owner_email,
  };
  const same =
    known &&
    (Object.keys(next) as (keyof Known)[]).every(
      key => next[key] === known?.[key],
    );

  return same ? known! : (known = next);
}

function describe(now: Known, agentSubject?: string): AccountState {
  // The account of an identity that is not in use here says nothing about the
  // one that is.
  const bound =
    !!now.boundAgent &&
    (!agentSubject || sameAgent(now.boundAgent, agentSubject));
  const account = typeof now.answer === 'object' ? now.answer : undefined;
  const address = pickAccountAddress(
    account && accountAddress(account),
    bound ? now.boundEmail : undefined,
  );
  const linked = !!account || bound || now.deviceLinked;
  const shared = { linked, adopted: bound, ...(address && { address }) };

  if (account) return { ...shared, status: 'signed-in', account };
  if (now.signingIn) return { ...shared, status: 'checking' };
  if (now.answer !== 'none')
    return { ...shared, status: now.answer as 'checking' | 'unreachable' };

  return { ...shared, status: linked ? 'needs-sign-in' : 'none' };
}

export function useAccountState(): AccountState {
  const [agent] = useCurrentAgent();
  const now = useSyncExternalStore(subscribe, read, read);

  return describe(now, agent?.subject);
}
