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
} from '../helpers/connectedApps';

/**
 * The apps the person let use their data (see ConnectAgentRoute) and the keys
 * they made (see CreateKeyDialog), each with what it can reach and a Revoke
 * button. What it can reach is read from the ACLs, so the list cannot drift
 * from what the app can actually open.
 */
export function ConnectedAppsCard({ home }: { home: string }) {
  const store = useStore();
  const [apps, setApps] = useState<string[]>();

  const refresh = useCallback(() => {
    listConnectedApps(store, home)
      .then(setApps)
      .catch(() => setApps([]));
  }, [store, home]);

  useEffect(refresh, [refresh]);

  if (!apps) {
    return null;
  }

  return (
    <List>
      {apps.length === 0 ? (
        <Muted data-test='connected-apps-empty'>
          No apps or keys yet. An AI assistant connected through the Atomic MCP
          server, or a key you make for a script, shows up here.
        </Muted>
      ) : (
        <Card data-test='connected-apps'>
          <List>
            {apps.map(subject => (
              <ConnectedApp
                key={subject}
                subject={subject}
                home={home}
                onRevoked={refresh}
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

function ConnectedApp({
  subject,
  home,
  onRevoked,
}: {
  subject: string;
  home: string;
  onRevoked: () => void;
}) {
  const store = useStore();
  const [name, setName] = useState<string>();
  const [grants, setGrants] = useState<AgentGrant[]>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();

  useEffect(() => {
    // Only what the person shared. What the app created itself it can also
    // edit, and revoking takes that away too, but listing it here is noise.
    grantsTo(store, subject)
      .then(all => setGrants(all.filter(isGivenGrant)))
      .catch(() => setGrants([]));

    // The app names itself on its own Agent resource. Ask the server: a copy
    // cached on this device may predate the app setting its name.
    store
      .fetchResourceFromServer(subject, { noWebSocket: true })
      .then(profile =>
        setName(profile.get(core.properties.name) as string | undefined),
      )
      .catch(() => undefined);
  }, [store, subject]);

  async function handleRevoke() {
    setBusy(true);
    setError(undefined);

    try {
      const report = await revokeAgent(store, subject);

      if (report.failed.length > 0) {
        const reasons = report.failed.map(f => f.reason).join('; ');
        setError(
          report.failed.length === 1
            ? `Still has access to 1 resource: ${reasons}`
            : `Still has access to ${report.failed.length} resources: ${reasons}`,
        );
      } else if (!report.complete) {
        setError(
          'Some access may be left: there was more than one search could show. Revoke again to continue.',
        );
      } else {
        await forgetConnectedApp(store, home, subject);
        onRevoked();
      }
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }

    setBusy(false);
  }

  const label = name ?? unnamedAppLabel(subject);

  return (
    <Item>
      <Details>
        <strong>{label}</strong>
        <Muted>
          {grants === undefined
            ? '…'
            : grants.length === 0
              ? 'No access left'
              : grants.map((grant, i) => (
                  <span key={grant.subject}>
                    {i > 0 && ', '}
                    <TargetName subject={grant.subject} />
                    {' · '}
                    <Level level={levelOfGrant(grant)} />
                  </span>
                ))}
        </Muted>
        {error && <ErrorLook>{error}</ErrorLook>}
      </Details>
      <Button
        subtle
        onClick={handleRevoke}
        disabled={busy}
        loading={busy ? 'Revoking' : undefined}
        data-test='connected-app-revoke'
      >
        Revoke
      </Button>
    </Item>
  );
}

/** Markup, because a lowercase string in code is not offered for translation. */
function Level({ level }: { level: GrantLevel }) {
  if (level === 'write') return <>can edit</>;
  if (level === 'append') return <>can add</>;

  return <>read only</>;
}

function TargetName({ subject }: { subject: string }) {
  const resource = useResource(subject);

  return <>{resource.loading ? '…' : resource.title}</>;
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
