import type { JSX } from 'react';
import { styled } from 'styled-components';
import { Button } from '@tomic/ui/components/Button';
import { Price } from '../../helpers/cloudServerPrice';
import { cloudServerSalesUrl } from '../../helpers/driveBillingUrl';
import { openExternal } from '../../helpers/openExternal';
import { useCloudServerPrice } from '../../hooks/useCloudServerPrice';
import { CARD_SUB_FONT } from '../cardSurface';

/** The button to a Cloud Server for this drive, with the service's own price. */
export function CloudServerUpgrade({
  portal,
  drive,
  driveName,
}: {
  portal: string;
  drive: string;
  driveName?: string;
}): JSX.Element {
  const price = useCloudServerPrice(portal);
  const amount = price ? <Price value={price} /> : null;

  return (
    <>
      <Button
        data-testid='cloud-server-upgrade'
        onClick={() =>
          void openExternal(cloudServerSalesUrl(portal, drive, driveName))
        }
      >
        Upgrade to Cloud Server
      </Button>
      {price && <From>From {amount}</From>}
    </>
  );
}

const From = styled.span`
  color: ${p => p.theme.colors.textLight};
  font-size: ${CARD_SUB_FONT};
`;
