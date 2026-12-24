import { useEffect, useState, type JSX } from 'react';
import { styled } from 'styled-components';
import { Price } from '../helpers/cloudServerPrice';
import { getCloudServerPrice } from '../helpers/managed/accountProviders';
import { hasManagedApi } from '../helpers/managed/api';
import {
  driveHasCloudEnrollment,
  getAccountServiceUrl,
} from '../helpers/managed/cloudSync';
import { cloudServerSalesUrl } from '../helpers/driveBillingUrl';
import { openExternal } from '../helpers/openExternal';

export type HostingHintReason =
  | 'no-always-on-device'
  | 'peer-limit'
  | 'own-server'
  | 'new-device'
  | 'no-local-storage'
  | 'invited-people';

/**
 * The one place the app mentions hosting by the account service: a muted line
 * and a plain link. The peer limit and what invited people can expect stay
 * visible without an offer. The price is the service's, and only asked for once
 * the hint is on screen.
 */
export function HostingHint({
  reason,
  drive,
  driveName,
}: {
  reason: HostingHintReason;
  drive?: string;
  driveName?: string;
}): JSX.Element | null {
  const service = getAccountServiceUrl();
  const [price, setPrice] = useState<string>();
  const amount = price ? <Price value={price} /> : null;
  const [hosted, setHosted] = useState(false);

  useEffect(() => {
    if (!service) return;

    let live = true;
    void getCloudServerPrice(service).then(p => live && setPrice(p));

    if (drive && hasManagedApi()) {
      driveHasCloudEnrollment(drive)
        .then(has => live && setHosted(has))
        .catch(() => undefined);
    }

    return () => {
      live = false;
    };
  }, [service, drive]);

  const copy: Record<HostingHintReason, [text: string, link: string]> = {
    'no-always-on-device': [
      'Nothing keeps this drive online while your devices are off.',
      'Get an always-on server',
    ],
    'peer-limit': [
      'Browser sync has reached its limit of peer connections.',
      'Keep everyone in sync with a Cloud Server',
    ],
    'own-server': ['Want a server of your own?', 'Get one hosted'],
    'new-device': [
      'Free browser sync is meant for small groups of up to 4 people.',
      'For more people, use a Cloud Server',
    ],
    'no-local-storage': [
      'A Cloud Server keeps your drives online, so any browser can open them.',
      'Get a Cloud Server',
    ],
    'invited-people': [
      'People you invite can open this drive only while one of your devices has Atomic open.',
      'Keep it online with a Cloud Server',
    ],
  };
  const [text, link] = copy[reason];

  if (!service || hosted) {
    if (reason === 'peer-limit') return <small role='status'>{text}</small>;
    if (reason === 'invited-people') return <Hint role='note'>{text}</Hint>;

    return null;
  }

  const url = cloudServerSalesUrl(service, drive, driveName);

  return (
    <Hint role='note' data-testid={`hosting-hint-${reason}`}>
      {text}{' '}
      <a
        href={url}
        target='_blank'
        rel='noreferrer'
        onClick={e => {
          e.preventDefault();
          void openExternal(url);
        }}
      >
        {link}
      </a>
      {/* Apart: the catalog trims a message's leading space, which glued
          the price to the link. */}
      {price && ' '}
      {price && <>from {amount}</>}.
    </Hint>
  );
}

const Hint = styled.small`
  display: block;
  color: ${p => p.theme.colors.textLight};
  text-wrap: pretty;

  a {
    color: ${p => p.theme.colors.main};
    text-decoration: underline;
  }
`;
