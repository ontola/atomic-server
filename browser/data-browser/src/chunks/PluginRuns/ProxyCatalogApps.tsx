import { useCallback, useEffect, useState } from 'react';
import toast from 'react-hot-toast';
import { FaPlug } from 'react-icons/fa6';
import {
  installCatalogPackage,
  useStore,
  type CatalogPackage,
} from '@tomic/react';
import { Button } from '@tomic/ui/components/Button';
import { Card } from '@tomic/ui/components/Card';
import { Column, Row } from '@tomic/ui/components/Row';
import { useNavigateWithTransition } from '@hooks/useNavigateWithTransition';
import { constructOpenURL } from '../../helpers/navigation';
import { usePackageReview } from './usePackageReview';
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
  connector: ServiceConnector;
}

/** The catalog's packaged plugin that connects services, and its class. */
export interface ServiceConnector {
  plugin: CatalogPackage;
  serviceClass: string;
}

/**
 * The services the configured integration proxy can connect to, on the Apps
 * page: every one that matches the search, or why none can be listed.
 */
export function ProxyCatalogApps({
  query,
  drive,
  connector,
}: ProxyCatalogAppsProps): React.JSX.Element {
  const catalog = useProxyCatalog();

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
        <ServiceCards services={visible} drive={drive} connector={connector} />
      </Column>
    </section>
  );
}

/**
 * A card per service, on the Apps page and in the New page's search. Connect
 * makes one resource for the service in the drive root (see
 * `connectService.ts`), installing the catalog's connecting plugin first when
 * this drive has none: the person reviews what it asks for, as for any
 * packaged plugin. A service that is already connected offers Open instead.
 */
export function ServiceCards({
  services,
  drive,
  connector,
}: {
  services: ProxyPlatform[];
  drive: string;
  connector: ServiceConnector;
}): React.JSX.Element {
  const store = useStore();
  const navigate = useNavigateWithTransition();
  const { plugin, serviceClass } = connector;
  const [connected, setConnected] = useState<Map<string, string>>(new Map());
  const [busy, setBusy] = useState<string>();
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

  // The first Connect installs the connecting plugin, through the review.
  const { review, dialog } = usePackageReview<ProxyPlatform>({
    drive,
    onApprove: async ({ published, context: service, config, grants }) => {
      const installation = await installCatalogPackage(store, {
        drive,
        published,
        grants,
        config,
      });
      await finish(service, installation);
    },
  });

  const connect = async (service: ProxyPlatform) => {
    setBusy(service.id);

    try {
      const installation = await findInstallation(store, drive, plugin.id);

      if (installation && 'paused' in installation) {
        toast.error(
          `${plugin.name} is paused in this drive. Resume it, then connect again.`,
        );
        navigate(constructOpenURL(installation.paused));

        return;
      }

      if (installation) {
        await finish(service, installation.active);

        return;
      }

      await review(plugin, service);
    } catch (error) {
      toast.error(error instanceof Error ? error.message : String(error));
    } finally {
      setBusy(undefined);
    }
  };

  return (
    <>
      <AppGrid>
        {services.map(entry => {
          const subject = connected.get(entry.id);

          return (
            <Card key={entry.id} data-proxy-platform={entry.id}>
              <Column gap='1rem'>
                <Row center justify='space-between'>
                  <AppAvatar aria-hidden>
                    <FaPlug />
                  </AppAvatar>
                  <Muted>{subject ? 'Connected' : 'Experimental'}</Muted>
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
      {dialog}
    </>
  );
}
