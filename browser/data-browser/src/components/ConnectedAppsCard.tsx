import { useCallback, useEffect, useState } from 'react';
import {
  core,
  grantsTo,
  isGivenGrant,
  levelOfGrant,
  revokeAgent,
  useResource,
  useStore,
  type AgentGrant,
  type GrantLevel,
  type GrantedPlace,
  type RevokeAgentReport,
} from '@tomic/react';
import { styled } from 'styled-components';
import { Button } from '@tomic/ui/components/Button';
import { Card } from '@tomic/ui/components/Card';
import { ErrorLook } from '@tomic/resource-ui/components/ErrorLook';
import { CreateKeyDialog } from './CreateKeyDialog';
import {
  forgetConnectedApp,
  listConnectedApps,
  unnamedAppLabel,
  type ConnectedApp,
} from '../helpers/connectedApps';
import { isOriginWithoutNode } from '../helpers/originNode';

/**
 * The apps the person let use their data (see ConnectAgentRoute) and the keys
 * they made (see CreateKeyDialog), each with what it can reach and a Revoke
 * button. What it can reach is read from the ACLs, so the list cannot drift
 * from what the app can actually open. A row only leaves when the servers that
 * hold the places confirmed that nothing is left, or when the person removes it
 * from the list themselves.
 */
export function ConnectedAppsCard({ home }: { home: string }) {
  const store = useStore();
  const [apps, setApps] = useState<ConnectedApp[] | 'failed'>();

  const refresh = useCallback(() => {
    listConnectedApps(store, home)
      .then(setApps)
      .catch(() => setApps('failed'));
  }, [store, home]);

  useEffect(refresh, [refresh]);

  if (!apps) {
    return null;
  }

  return (
    <List>
      {apps === 'failed' ? (
        <ErrorLook>Your apps and keys could not be loaded.</ErrorLook>
      ) : apps.length === 0 ? (
        <Muted data-test='connected-apps-empty'>
          No apps or keys yet. An AI assistant connected through the Atomic MCP
          server, or a key you make for a script, shows up here.
        </Muted>
      ) : (
        <Card data-test='connected-apps'>
          <List>
            {apps.map(app => (
              <ConnectedAppRow
                key={app.subject}
                app={app}
                home={home}
                onForgotten={refresh}
              />
            ))}
          </List>
        </Card>
      )}
      <div>
        <CreateKeyDialog onCreated={refresh} />
      </div>
    </List>
  );
}

function ConnectedAppRow({
  app: { subject, places },
  home,
  onForgotten,
}: {
  app: ConnectedApp;
  home: string;
  onForgotten: () => void;
}) {
  const store = useStore();
  const [name, setName] = useState<string>();
  const [busy, setBusy] = useState(false);
  const [report, setReport] = useState<RevokeAgentReport>();
  const [error, setError] = useState<string>();

  useEffect(() => {
    // The app names itself on its own Agent resource. Ask the server: a copy
    // cached on this device may predate the app setting its name.
    store
      .fetchResourceFromServer(subject, { noWebSocket: true })
      .then(profile =>
        setName(profile.get(core.properties.name) as string | undefined),
      )
      .catch(() => undefined);
  }, [store, subject]);

  async function run(action: () => Promise<void>) {
    setBusy(true);
    setError(undefined);
    setReport(undefined);

    try {
      await action();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }

    setBusy(false);
  }

  async function forget() {
    await forgetConnectedApp(store, home, subject);
    onForgotten();
  }

  async function revoke() {
    const inUse = store.getServerUrl();
    const result = await revokeAgent(store, subject, {
      known: places,
      servers: isOriginWithoutNode(inUse) ? [] : [inUse],
    });

    // Only a server that held something can confirm that nothing is left.
    if (result.complete && places.length + result.revoked.length > 0) {
      await forget();
    } else {
      setReport(result);
    }
  }

  const label = name ?? unnamedAppLabel(subject);

  return (
    <Item>
      <Details>
        <strong>{label}</strong>
        <Muted>
          {/* Again after a revoke that left the row. */}
          <Reach key={String(busy)} agent={subject} places={places} />
        </Muted>
        {error && <ErrorLook>{error}</ErrorLook>}
        {report && (
          <NotRevoked
            report={report}
            onForget={() => run(forget)}
            disabled={busy}
          />
        )}
      </Details>
      <Button
        subtle
        onClick={() => run(revoke)}
        disabled={busy}
        loading={busy ? 'Revoking' : undefined}
        data-test='connected-app-revoke'
      >
        Revoke
      </Button>
    </Item>
  );
}

/** What the agent can open, as far as the server in use knows, and the places
 * it was given on other servers. */
function Reach({ agent, places }: { agent: string; places: GrantedPlace[] }) {
  const store = useStore();
  const [grants, setGrants] = useState<AgentGrant[] | 'unknown'>();
  const inUse = hostOf(store.getServerUrl());
  const elsewhere = places.filter(place => hostOf(place.server) !== inUse);

  useEffect(() => {
    // Only what the person shared. What the app created itself it can also
    // edit, and revoking takes that away too, but listing it here is noise.
    grantsTo(store, agent)
      .then(all => {
        const given = all.filter(isGivenGrant);
        // Offline this only searched the copy on this device.
        const sure = given.length > 0 || store.serverConnected;
        setGrants(sure ? given : 'unknown');
      })
      .catch(() => setGrants('unknown'));
  }, [store, agent]);

  if (grants === undefined) return <>…</>;

  if (grants === 'unknown') {
    return <>Could not check what this has access to</>;
  }

  if (grants.length + elsewhere.length === 0) {
    return <>No access found on this server</>;
  }

  return (
    <>
      {grants.map((grant, i) => (
        <span key={grant.subject}>
          {i > 0 && ', '}
          <TargetName subject={grant.subject} />
          {' · '}
          <Level level={levelOfGrant(grant)} />
        </span>
      ))}
      {elsewhere.map((place, i) => (
        <span key={place.subject}>
          {i + grants.length > 0 && ', '}
          <TargetName subject={place.subject} />
          {' · '}
          {hostOf(place.server)}
        </span>
      ))}
    </>
  );
}

/** Why the row is still there after Revoke. */
function NotRevoked({
  report,
  onForget,
  disabled,
}: {
  report: RevokeAgentReport;
  onForget: () => void;
  disabled: boolean;
}) {
  const { failed, unreachable, unlocated, complete } = report;
  const servers = unreachable.map(hostOf).join(', ');
  // Without an answer from the server, every other reason is the same one.
  const reasons = failed.filter(f => f.elsewhere || unreachable.length === 0);

  if (failed.length + unreachable.length > 0) {
    return (
      <div role='alert' data-test='connected-app-not-revoked'>
        {unreachable.length > 0 && (
          <ErrorLook>
            No answer from {servers}, so this may still have access. Check your
            connection and revoke again.
          </ErrorLook>
        )}
        {reasons.map(failure => (
          <ErrorLook key={failure.subject}>
            <TargetName subject={failure.subject} />
            {': '}
            {failure.elsewhere ? (
              <>
                this still has access there, on {hostOf(failure.elsewhere)}.
                Open that drive and revoke again.
              </>
            ) : (
              <>this may still have access. {failure.reason}</>
            )}
          </ErrorLook>
        ))}
      </div>
    );
  }

  if (!complete && unlocated.length === 0) {
    return (
      <ErrorLook role='alert'>
        Some access may be left: there was more than one search could show.
        Revoke again to continue.
      </ErrorLook>
    );
  }

  return (
    <div role='alert' data-test='connected-app-not-found'>
      <p>
        No access was found on this server. It may still work on another server.
        If you no longer need it here, you can remove it from this list. That
        does not take away any access.
      </p>
      <Button
        subtle
        onClick={onForget}
        disabled={disabled}
        data-test='connected-app-forget'
      >
        Remove from list
      </Button>
    </div>
  );
}

const hostOf = (url: string) => (URL.canParse(url) ? new URL(url).host : url);

/** Markup, because a lowercase string in code is not offered for translation. */
function Level({ level }: { level: GrantLevel }) {
  if (level === 'write') return <>can edit</>;
  if (level === 'append') return <>can add</>;

  return <>read only</>;
}

function TargetName({ subject }: { subject: string }) {
  const resource = useResource(subject);

  if (resource.loading) return <>…</>;
  if (resource.error) return <>An item</>;

  return <>{resource.title}</>;
}

const List = styled.div`
  display: flex;
  flex-direction: column;
  gap: 1rem;
`;

const Item = styled.div`
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 1rem;

  & > button {
    flex-shrink: 0;
  }
`;

const Details = styled.div`
  display: flex;
  flex-direction: column;
  gap: 0.25rem;
  min-width: 0;
`;

const Muted = styled.span`
  color: ${p => p.theme.colors.textLight};
`;
