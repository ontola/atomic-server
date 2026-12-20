import { useCallback, useEffect, useState } from 'react';
import toast from 'react-hot-toast';
import { FaPlug } from 'react-icons/fa6';
import {
  installCatalogPackage,
  publishCatalogPackage,
  useStore,
  type CatalogPackage,
  type JSONValue,
  type PublishedCatalogPackage,
} from '@tomic/react';
import { Button } from '@tomic/ui/components/Button';
import { Card } from '@tomic/ui/components/Card';
import { Column, Row } from '@tomic/ui/components/Row';
import { useNavigateWithTransition } from '@hooks/useNavigateWithTransition';
import { constructOpenURL } from '../../helpers/navigation';
import {
  InstallationReviewDialog,
  type PendingInstallation,
} from '../Plugins/InstallationReviewDialog';
import { AppAvatar, AppGrid, Muted } from './CatalogApps';
import {
  createServiceResource,
  findInstallation,
  readConnectedServices,
} from './connectService';
import {
  useProxyCatalog,
  visibleProxyPlatforms,
  type ProxyPlatform,
} from './proxyCatalog';

interface ProxyCatalogAppsProps {
  /** The Apps page's search text. */
  query: string;
  drive: string;
  /** The catalog's packaged plugin that connects services, and its class. */
  connector: { plugin: CatalogPackage; serviceClass: string };
}

/**
 * The services the configured integration proxy can connect to. Connect makes
 * one resource for the service in the drive root (see `connectService.ts`),
 * installing the catalog's connecting plugin first when this drive has none:
 * the person reviews what it asks for, as for any packaged plugin. A service
 * that is already connected offers Open instead.
 */
export function ProxyCatalogApps({
  query,
  drive,
  connector,
}: ProxyCatalogAppsProps): React.JSX.Element {
  const store = useStore();
  const navigate = useNavigateWithTransition();
  const catalog = useProxyCatalog();
  const { plugin, serviceClass } = connector;
  const [connected, setConnected] = useState<Map<string, string>>(new Map());
  const [busy, setBusy] = useState<string>();
  // The connecting plugin, published to this node and waiting for review,
  // and the service that asked for it.
  const [reviewing, setReviewing] = useState<{
    published: PublishedCatalogPackage;
    pending: PendingInstallation;
    service: ProxyPlatform;
  }>();

  const refresh = useCallback(
    () => readConnectedServices(store, drive, serviceClass).then(setConnected),
    [store, drive, serviceClass],
  );

  useEffect(() => {
    refresh().catch(() => setConnected(new Map()));
  }, [refresh]);

  const finish = async (service: ProxyPlatform, installation: string) => {
    const subject = await createServiceResource(store, {
      drive,
      serviceClass,
      service,
      installation,
    });
    await refresh();
    navigate(constructOpenURL(subject));
  };

  const connect = async (service: ProxyPlatform) => {
    setBusy(service.id);

    try {
      const installation = await findInstallation(store, drive, plugin.id);

      if (installation) {
        await finish(service, installation);

        return;
      }

      const published = await publishCatalogPackage(store, {
        drive,
        pkg: plugin,
      });
      setReviewing({
        published,
        service,
        pending: {
          review: published.review,
          release: published.release,
          title: plugin.name,
          description: plugin.description,
          emoji: plugin.emoji,
        },
      });
    } catch (error) {
      toast.error(error instanceof Error ? error.message : String(error));
    } finally {
      setBusy(undefined);
    }
  };

  const confirmInstall = async (
    _pending: PendingInstallation,
    config: JSONValue | undefined,
    grants: string[],
  ) => {
    if (!reviewing) return;

    const installation = await installCatalogPackage(store, {
      drive,
      published: reviewing.published,
      grants,
      config,
    });
    await finish(reviewing.service, installation);
  };

  if (catalog.status === 'loading') {
    return <p aria-live='polite'>Loading integration proxy catalog…</p>;
  }

  if (catalog.status === 'error') {
    return (
      <p role='alert'>
        Could not load services from {catalog.origin}: {catalog.message}
      </p>
    );
  }

  const visible = visibleProxyPlatforms(catalog.entries, query);

  return (
    <section aria-label='Integration proxy apps'>
      <Column gap='0.75rem'>
        <h2>Services</h2>
        <p>
          Services the integration proxy at <code>{catalog.origin}</code> can
          connect to. Connect one to add it to this drive, then add your
          accounts there.
        </p>
        {visible.length === 0 && <p>No matching services.</p>}
        <AppGrid>
          {visible.map(entry => {
            const subject = connected.get(entry.id);

            return (
              <Card key={entry.id} data-proxy-platform={entry.id}>
                <Column gap='1rem'>
                  <Row center justify='space-between'>
                    <AppAvatar aria-hidden>
                      <FaPlug />
                    </AppAvatar>
                    <Muted>{subject ? 'Connected' : 'Integration proxy'}</Muted>
                  </Row>
                  <div>
                    <h3>{entry.name}</h3>
                    <Muted>{entry.description || entry.id}</Muted>
                  </div>
                  <Row>
                    {subject ? (
                      <Button
                        subtle
                        onClick={() => navigate(constructOpenURL(subject))}
                        aria-label={`Open ${entry.name}`}
                      >
                        Open
                      </Button>
                    ) : (
                      <Button
                        disabled={busy !== undefined}
                        onClick={() => connect(entry)}
                        aria-label={`Connect ${entry.name}`}
                      >
                        {busy === entry.id ? 'Connecting…' : 'Connect'}
                      </Button>
                    )}
                  </Row>
                </Column>
              </Card>
            );
          })}
        </AppGrid>
      </Column>
      <InstallationReviewDialog
        pending={reviewing?.pending}
        onClose={() => setReviewing(undefined)}
        onInstall={confirmInstall}
      />
    </section>
  );
}
