import { useRef, useState, type JSX } from 'react';
import { useCurrentAgent } from '@tomic/react';
import { Dialog, useDialog } from '../components/Dialog';
import { openSaveWorkDialog } from '../components/SaveWork/saveWorkDialogState';
import { GuestSignOutConfirm } from '../components/Settings/GuestSignOutConfirm';
import { isIdentityBackedUp } from '../helpers/managed/signOut';
import { paths } from '../routes/paths';
import { useAccountState } from './useAccountState';
import { useNavigateWithTransition } from './useNavigateWithTransition';

/**
 * Every screen that signs someone out goes through this: when no backup of
 * the identity in use is found, it asks before the key leaves this device.
 * Render `dialog`, and call `guard` with what signs out.
 */
export function useSignOutGuard(): {
  guard: (
    signOut: () => Promise<void>,
    /** `forget`: the copy of the backup on this device goes too. */
    options?: { forget?: boolean },
  ) => Promise<void>;
  /** The backup is being looked up. */
  checking: boolean;
  dialog: JSX.Element;
} {
  const [agent] = useCurrentAgent();
  const { linked } = useAccountState();
  const navigate = useNavigateWithTransition();
  const [dialogProps, show, close, visible] = useDialog();
  const [checking, setChecking] = useState(false);
  const running = useRef(false);
  const pending = useRef<() => Promise<void>>(undefined);

  async function guard(
    signOut: () => Promise<void>,
    options?: { forget?: boolean },
  ) {
    if (running.current) return;
    running.current = true;
    setChecking(true);

    const safe =
      !agent?.subject || (await isIdentityBackedUp(agent.subject, options));

    running.current = false;
    setChecking(false);

    if (safe) return signOut();
    pending.current = signOut;
    show();
  }

  function saveFirst() {
    close();

    // Registering is all a guest needs. An account that is already there but
    // has no backup gets one under Security.
    if (!linked && window.location.pathname === paths.appSettings)
      openSaveWorkDialog();
    else navigate(paths.accountSettings);
  }

  return {
    guard,
    checking,
    dialog: (
      <Dialog {...dialogProps} width='30rem'>
        {visible && (
          <GuestSignOutConfirm
            hasAccount={linked}
            onCancel={() => close()}
            onSaveFirst={saveFirst}
            onConfirm={() => {
              close();
              void pending.current?.();
            }}
          />
        )}
      </Dialog>
    ),
  };
}
