import { lazy, Suspense, useEffect, useState, type JSX } from 'react';
import { useLocation } from '@tanstack/react-router';
import {
  Dialog,
  DialogActions,
  DialogContent,
  DialogTitle,
  useDialog,
} from '../Dialog';
import { Button } from '../Button';
import { Spinner } from '../Spinner';
import { getAccountServiceUrl } from '../../helpers/managed/cloudSync';
import { PRODUCT_NAME } from '../../helpers/managed/product';
import {
  subscribeSaveWorkDialog,
  type SaveWorkIntent,
} from './saveWorkDialogState';

// The account sign-in and device-pairing forms are only needed once the dialog
// opens, so they stay out of the first-load bundle.
const SaveWorkContent = lazy(() =>
  import('./SaveWorkContent').then(m => ({ default: m.SaveWorkContent })),
);

/** Shows the Save dialog when something calls `openSaveWorkDialog()`. */
export function SaveWorkDialogHost(): JSX.Element {
  const portalUrl = getAccountServiceUrl();
  const { pathname } = useLocation();
  const [dialogProps, show, close, visible] = useDialog();
  const [openedOn, setOpenedOn] = useState<string>();
  const [intent, setIntent] = useState<SaveWorkIntent>('save');

  useEffect(
    () =>
      subscribeSaveWorkDialog(why => {
        setIntent(why);
        setOpenedOn(pathname);
        show();
      }),
    [show, pathname],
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
