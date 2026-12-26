import { useEffect, useState } from 'react';
import { core, useResource, useStore, useString } from '@tomic/react';
import {
  DialogContent,
  DialogTitle,
} from '@tomic/resource-ui/components/Dialog/index';
import { Button } from '@tomic/ui/components/Button';
import { Row } from '@tomic/ui/components/Row';
import { Price } from '@helpers/cloudServerPrice';
import { cloudServerSalesUrl } from '@helpers/driveBillingUrl';
import {
  getCloudServerOffer,
  type CloudServerOffer,
} from '@helpers/managed/accountProviders';
import { getAccountServiceUrl } from '@helpers/managed/cloudSync';
import { openExternal } from '@helpers/openExternal';
import { withDeadline } from '@helpers/withDeadline';
import { useNavigateWithTransition } from '../../hooks/useNavigateWithTransition';
import { paths } from '../../routes/paths';
import type { HostingUnavailableError } from './hostingClient';

const NO_OFFER: CloudServerOffer = { websiteHosting: false };

/** Why this website cannot go online from here, and what the person can do. */
export function WebsiteNeedsHosting({
  reason,
}: {
  reason: HostingUnavailableError['reason'];
}) {
  return (
    <>
      <DialogTitle>
        <h1>Put your website online</h1>
      </DialogTitle>
      <DialogContent>
        {reason === 'no-server' ? (
          <>
            <p>
              A website needs a server that is always on. This drive has no
              server yet, so nobody else can open your website.
            </p>
            <GetServer />
          </>
        ) : (
          <p>
            Publishing websites is not turned on for this server. You can still
            edit and preview this website.
          </p>
        )}
      </DialogContent>
    </>
  );
}

/** Cloud Server, only where the account service says it hosts websites. */
function GetServer() {
  const store = useStore();
  const navigate = useNavigateWithTransition();
  const drive = store.getDrive();
  const [driveName] = useString(useResource(drive), core.properties.name);
  const service = getAccountServiceUrl();
  const [offer, setOffer] = useState<CloudServerOffer | undefined>(
    service ? undefined : NO_OFFER,
  );

  useEffect(() => {
    if (!service) return;
    let live = true;
    void withDeadline(getCloudServerOffer(service), 2_000, NO_OFFER).then(
      value => live && setOffer(value),
    );

    return () => {
      live = false;
    };
  }, [service]);

  if (!offer) return null;

  if (!service || !offer.websiteHosting)
    return (
      <>
        <p>Connect or self-host a server in Sync settings to publish it.</p>
        <Row>
          <Button subtle onClick={() => navigate(paths.sync)}>
            Open Sync settings
          </Button>
        </Row>
      </>
    );

  const amount = offer.price ? <Price value={offer.price} /> : null;

  return (
    <Row gap='0.75rem' center wrapItems>
      <Button
        onClick={() =>
          openExternal(cloudServerSalesUrl(service, drive, driveName))
        }
      >
        Get a Cloud Server
      </Button>
      {amount && <span>from {amount}</span>}
    </Row>
  );
}
