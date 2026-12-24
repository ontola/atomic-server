import { useState } from 'react';
import { createRoute } from '@tanstack/react-router';
import {
  GrantAgentError,
  grantAgent,
  isLoopbackHost,
  useStore,
} from '@tomic/react';
import { Button } from '@tomic/ui/components/Button';
import {
  ConnectAppForm,
  ConnectPage,
  toggleSubject,
  useConnectableDrives,
} from '../components/ConnectAppForm';
import { useSettings } from '../helpers/AppSettings';
import { grantFailureMessage } from '../helpers/connectableDrives';
import { rememberConnectedApp } from '../helpers/connectedApps';
import {
  approveAuthorization,
  isTrustedServer,
  requestIssuedAgent,
} from '../helpers/hostedMcp';
import { isRunningInTauri } from '../helpers/tauri';
import { signInPath } from '../helpers/returnPath';
import { useAdvertisedMcpUrl } from '../hooks/useAdvertisedMcpUrl';
import { useNavigateWithTransition } from '../hooks/useNavigateWithTransition';
import { pathNames, paths } from './paths';
import { appRoute } from './RootRoutes';

export interface AuthorizeMcpSearch {
  server: string;
  client_id: string;
  client_name: string;
  redirect_uri: string;
  code_challenge: string;
  /** `read write` when the client asks to edit, which only sets the default. */
  scope?: string;
  state?: string;
}

const text = (value: unknown) => (typeof value === 'string' ? value : '');

/**
 * /app/authorize-mcp?server=&client_id=&client_name=&redirect_uri=&code_challenge=[&state=]
 *
 * Where a person lets an MCP client that runs elsewhere (claude.ai, for one)
 * read, and if they allow it edit, their data. The node's `/oauth/authorize` sends the browser here. On
 * Allow the app asks the node for an identity for that client, gives it read
 * rights on the drives picked (to edit as well, if allowed), and sends the
 * browser back to the client. The client can only reach what is picked here;
 * revoke it under Apps and keys in account settings.
 */
export const AuthorizeMcpRoute = createRoute({
  path: pathNames.authorizeMcp,
  component: () => <AuthorizeMcpPage />,
  getParentRoute: () => appRoute,
  validateSearch: (search): AuthorizeMcpSearch => ({
    server: text(search.server),
    client_id: text(search.client_id),
    client_name: text(search.client_name),
    redirect_uri: text(search.redirect_uri),
    code_challenge: text(search.code_challenge),
    scope: text(search.scope) || undefined,
    state: text(search.state) || undefined,
  }),
});

function isLoopback(uri: string): boolean {
  try {
    return isLoopbackHost(new URL(uri).hostname);
  } catch {
    return false;
  }
}

function hostOf(uri: string): string | undefined {
  try {
    const url = new URL(uri);

    return url.host || url.protocol;
  } catch {
    return undefined;
  }
}

function AuthorizeMcpPage() {
  const store = useStore();
  const navigate = useNavigateWithTransition();
  const { agent, drive } = useSettings();
  const search = AuthorizeMcpRoute.useSearch();
  const { privateDrive, homeLoading, catalog, available, unavailable } =
    useConnectableDrives();
  const [picked, setPicked] = useState<string[] | undefined>();
  const [write, setWrite] = useState<boolean | undefined>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();

  const name = search.client_name.trim() || 'An app';
  const host = hostOf(search.redirect_uri);
  const serverHost = hostOf(search.server);
  const known = [
    window.location.origin,
    store.getServerUrl(),
    drive,
    privateDrive,
  ];
  const trustedDirectly =
    !!search.server && isTrustedServer(search.server, known);
  // A gateway that serves the person's server under one shared address (a
  // hosting provider's) is trusted because that server names it on `/server`.
  const advertised = useAdvertisedMcpUrl(
    search.server && !trustedDirectly ? store.getServerUrl() : undefined,
  );
  const trusted =
    trustedDirectly ||
    (!!search.server &&
      !!advertised &&
      isTrustedServer(search.server, [advertised]));
  const selected = (
    picked ?? (drive && available.includes(drive) ? [drive] : [])
  ).filter(subject => available.includes(subject));
  const canEdit = write ?? search.scope?.split(' ').includes('write') === true;
  const action = canEdit ? 'read and edit' : 'read';
  const complete =
    search.server &&
    search.client_id &&
    search.redirect_uri &&
    search.code_challenge;

  if (!complete || !host) {
    return (
      <ConnectPage>
        <h1>Connect an app</h1>
        <p>
          This link is incomplete. Start again from the app that sent you here.
        </p>
      </ConnectPage>
    );
  }

  if (!trusted && advertised === undefined) {
    return (
      <ConnectPage>
        <h1>Connect an app</h1>
      </ConnectPage>
    );
  }

  if (!trusted) {
    return (
      <ConnectPage>
        <h1>Connect an app</h1>
        <p>
          This link points at {serverHost ?? 'an unknown server'}, which is not
          the server you are signed in to, so nothing was shared. Start again
          from the app that sent you here, using your own server.
        </p>
      </ConnectPage>
    );
  }

  if (!agent?.subject && !isRunningInTauri() && isLoopback(search.server)) {
    // An agent on this machine (Codex, say) opened this page in a browser. The
    // person's identity lives in the desktop app, so hand the request over.
    const params = new URLSearchParams(
      Object.entries(search).filter(
        (entry): entry is [string, string] => !!entry[1],
      ),
    );

    return (
      <ConnectPage>
        <h1>Connect an app</h1>
        <p>
          <strong data-test='authorize-mcp-name'>{name}</strong> asks to connect
          to Atomic on this computer. Approve it in the Atomic desktop app,
          where you are signed in.
        </p>
        <Button
          onClick={() =>
            window.location.assign(`atomic://authorize-mcp?${params}`)
          }
        >
          Open in Atomic
        </Button>
      </ConnectPage>
    );
  }

  if (!agent?.subject) {
    return (
      <ConnectPage>
        <h1>Connect an app</h1>
        <p>Sign in first, then open this link again.</p>
        <Button onClick={() => navigate(signInPath(window.location))}>
          Sign in
        </Button>
      </ConnectPage>
    );
  }

  async function describeFailure(e: GrantAgentError) {
    const titles = new Map<string, string>();

    for (const { subject } of e.failed) {
      titles.set(subject, (await store.getResource(subject)).title);
    }

    return grantFailureMessage(
      e.failed,
      subject => titles.get(subject) ?? 'A drive',
      name,
      serverHost ?? 'this server',
    );
  }

  async function handleAllow() {
    setBusy(true);
    setError(undefined);

    try {
      const home = privateDrive ?? drive;

      if (!home) {
        throw new Error('Open one of your drives first.');
      }

      const issued = await requestIssuedAgent(
        store,
        search.server,
        search.client_id,
      );

      try {
        await grantAgent(
          store,
          issued.agent,
          selected,
          canEdit ? 'write' : 'read',
        );
      } catch (e) {
        if (!(e instanceof GrantAgentError)) throw e;

        // Some drives did get it: keep those revocable.
        if (e.granted.length > 0) {
          await rememberConnectedApp(store, home, issued.agent, e.granted);
        }

        throw new Error(await describeFailure(e));
      }

      await rememberConnectedApp(store, home, issued.agent, selected);

      const redirect = await approveAuthorization(store, search.server, {
        clientId: search.client_id,
        redirectUri: search.redirect_uri,
        codeChallenge: search.code_challenge,
        nonce: issued.nonce,
        write: canEdit,
        state: search.state,
      });

      if (isRunningInTauri() && isLoopback(redirect)) {
        // The client listens on this machine: tell it, and stay in the app
        // rather than navigating the window away from it.
        await fetch(redirect, { mode: 'no-cors' });
        navigate(paths.accountSettings);

        return;
      }

      // Away from the app: the client takes over from here.
      window.location.assign(redirect);

      return;
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }

    setBusy(false);
  }

  return (
    <ConnectPage>
      <h1>Connect an app that returns to {host}</h1>
      <p>
        <strong data-test='authorize-mcp-name'>{name}</strong> asks to {action}
        your data on {serverHost}.
      </p>
      <p>
        When you allow it, you go back to {host}. The name is chosen by the app,
        so only allow it if that is where you expect to go. It gets its own
        access, so your secret stays with you, and you can revoke it at any
        time.
      </p>

      <ConnectAppForm
        subjects={catalog.subjects}
        unavailable={unavailable}
        selected={selected}
        onToggle={(subject, on) =>
          setPicked(toggleSubject(selected, subject, on))
        }
        onToggleAll={on => setPicked(on ? available : [])}
        canEdit={canEdit}
        onCanEditChange={setWrite}
        error={error}
        busy={busy}
        disabled={homeLoading}
        onAllow={handleAllow}
        onCancel={() => navigate(paths.accountSettings)}
        testId='authorize-mcp'
      />
    </ConnectPage>
  );
}
