import { createRoute, useNavigate } from '@tanstack/react-router';
import { useEffect, useRef, useState, type JSX } from 'react';
import { appRoute } from './RootRoutes';
import { pathNames, paths } from './paths';
import { Page, Shell, Subtitle, Title } from '../views/getting-started/chrome';
import { Button } from '@tomic/ui/components/Button';
import { cameFromPortal, portalReturnUrl } from '../helpers/managed/signOut';
import { useSignOut } from '../hooks/useSignOut';
import { useSignOutGuard } from '../hooks/useSignOutGuard';

/**
 * Signing out on the account portal passes through here, so the identity's
 * key leaves this browser too: one sign-in, one sign-out. Coming from the
 * portal it signs out straight away and goes back, unless that would lose the
 * key; any other page that links here has to ask first, so a link cannot sign
 * anyone out.
 */
export const SignOutRoute = createRoute({
  path: pathNames.signOut,
  getParentRoute: () => appRoute,
  validateSearch: (search: Record<string, unknown>): { return?: string } => ({
    return: typeof search.return === 'string' ? search.return : undefined,
  }),
  component: SignOutPage,
});

function SignOutPage(): JSX.Element {
  const signOutAndReset = useSignOut();
  const { guard, checking, dialog } = useSignOutGuard();
  const navigate = useNavigate();
  const { return: returnTo } = SignOutRoute.useSearch();
  const [busy, setBusy] = useState(false);
  const started = useRef(false);

  async function signOut() {
    if (started.current) return;
    started.current = true;
    setBusy(true);
    await signOutAndReset();
    const back = portalReturnUrl(returnTo);

    if (back) window.location.replace(back);
    else navigate({ to: paths.welcome, replace: true });
  }

  useEffect(() => {
    if (cameFromPortal()) void guard(signOut);
  }, []);

  return (
    <Shell>
      <Page>
        <Title as='h1'>Sign out</Title>
        <Subtitle>
          This signs you out of your account and removes your key from this
          browser.
        </Subtitle>
        <Button disabled={busy || checking} onClick={() => void guard(signOut)}>
          {busy ? 'Signing out…' : 'Sign out'}
        </Button>
        {dialog}
      </Page>
    </Shell>
  );
}
