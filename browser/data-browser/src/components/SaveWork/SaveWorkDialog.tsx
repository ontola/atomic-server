import { lazy, Suspense, useEffect, useRef, useState, type JSX } from 'react';
import { useLocation } from '@tanstack/react-router';
import { useStore } from '@tomic/react';
import { toast } from 'react-hot-toast';
import {
  Dialog,
  DialogActions,
  DialogContent,
  DialogTitle,
  useDialog,
} from '../Dialog';
import { Button } from '../Button';
import { Spinner } from '../Spinner';
import { signInWithIdentity } from '../../helpers/managed/agentSession';
import { getAccountServiceUrl } from '../../helpers/managed/cloudSync';
import { PRODUCT_NAME } from '../../helpers/managed/product';
import {
  accountAddress,
  getManagedAccountOrNull,
} from '../../helpers/managed/session';
import { useAccountState } from '../../hooks/useAccountState';
import { pickAccountAddress } from '../SideBar/accountRowName';
import {
  openSaveWorkDialog,
  subscribeSaveWorkDialog,
  type HeldIdentity,
  type SaveWorkIntent,
} from './saveWorkDialogState';

// The account sign-in and device-pairing forms are only needed once the dialog
// opens, so they stay out of the first-load bundle.
const SaveWorkContent = lazy(() =>
  import('./SaveWorkContent').then(m => ({ default: m.SaveWorkContent })),
);

/** The address to thank them with, or nothing when it is not known. */
async function signedInAddress(): Promise<string | undefined> {
  const account = await getManagedAccountOrNull();

  return pickAccountAddress(account ? accountAddress(account) : undefined);
}

/**
 * Shows the Save dialog when something calls `openSaveWorkDialog()`. To sign
 * in, the identity this app is already open with goes first: when the account
 * knows it, there is nothing left to ask.
 */
export function SaveWorkDialogHost(): JSX.Element {
  const portalUrl = getAccountServiceUrl();
  const store = useStore();
  const { pathname } = useLocation();
  const [dialogProps, show, close, visible] = useDialog();
  const [openedOn, setOpenedOn] = useState<string>();
  const [intent, setIntent] = useState<SaveWorkIntent>('save');
  const [held, setHeld] = useState<HeldIdentity>();
  // Someone whose account is known here has nothing to register.
  const { linked } = useAccountState();
  const trying = useRef(false);
  const path = useRef(pathname);

  useEffect(() => {
    path.current = pathname;
  }, [pathname]);

  useEffect(
    () =>
      subscribeSaveWorkDialog(why => {
        const signIn = why === 'sign-in' || linked;
        const agent = store.getAgent();
        const from = path.current;

        const open = (outcome?: HeldIdentity) => {
          setHeld(outcome);
          setIntent(signIn ? 'sign-in' : 'save');
          setOpenedOn(from);
          show();
        };

        if (!signIn || !agent) return open();
        if (trying.current) return;

        trying.current = true;

        void signInWithIdentity(agent).then(async outcome => {
          trying.current = false;

          if (outcome === 'signed-in') {
            const email = await signedInAddress();
            toast.success(email ? `Signed in as ${email}` : 'Signed in');
            close(true);

            return;
          }

          // They went elsewhere meanwhile, or are somebody else now.
          if (path.current !== from || store.getAgent() !== agent) return;

          open(outcome === 'not-here' ? undefined : outcome);
        });
      }),
    [show, close, store, linked],
  );

  // Signing in can send the page elsewhere (the identity gate's hand-over).
  useEffect(() => {
    if (openedOn !== undefined && pathname !== openedOn) {
      setOpenedOn(undefined);
      close();
    }
  }, [pathname, openedOn, close]);

  return (
    <Dialog {...dialogProps}>
      <DialogTitle>
        <h1>
          {!getAccountServiceUrl()
            ? 'Connect a device'
            : intent === 'sign-in'
              ? `Sign in to ${PRODUCT_NAME}`
              : 'Register with email'}
        </h1>
      </DialogTitle>
      <DialogContent>
        {/* Only while open: the closed dialog stays in the DOM, and a hidden
            second Connect a device form would share the Sync page's ids. */}
        {visible && (
          <Suspense fallback={<Spinner />}>
            <SaveWorkContent
              portalUrl={portalUrl}
              intent={intent}
              held={held}
              onRetryHeld={() => openSaveWorkDialog(intent)}
              onDone={() => close(true)}
            />
          </Suspense>
        )}
      </DialogContent>
      <DialogActions>
        <Button subtle onClick={() => close()}>
          Not now
        </Button>
      </DialogActions>
    </Dialog>
  );
}
