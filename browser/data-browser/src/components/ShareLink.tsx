import { useEffect, useId, useState, type JSX, type ReactNode } from 'react';
import { styled } from 'styled-components';
import toast from 'react-hot-toast';
import QRCode from 'qrcode';
import {
  FaArrowUpRightFromSquare,
  FaCode,
  FaCopy,
  FaQrcode,
} from 'react-icons/fa6';
import { Button, ButtonSubtle } from '@tomic/ui/components/Button';
import { Column, Row } from '@tomic/ui/components/Row';

/** Always show the address and its actions. Expand one sharing option at a time. */
export function ShareLink({
  url,
  qrAlt,
  embed,
}: {
  url: string;
  qrAlt: string;
  embed?: ReactNode;
}): JSX.Element {
  const panelId = useId();
  const [panel, setPanel] = useState<'qr' | 'embed'>();
  const [qr, setQr] = useState<{ url: string; src: string }>();
  const showQr = !embed || panel === 'qr';

  useEffect(() => {
    if (!showQr || qr?.url === url) return;
    let cancelled = false;

    QRCode.toDataURL(url, { margin: 4, width: 384 }).then(src => {
      if (!cancelled) setQr({ url, src });
    });

    return () => {
      cancelled = true;
    };
  }, [url, showQr, qr]);

  const copyLink = async () => {
    try {
      await navigator.clipboard.writeText(url);
      toast.success('Link copied to clipboard');
    } catch {
      toast.error('Could not copy the link. Select it and copy it by hand.');
    }
  };

  return (
    <Column gap='0.875rem'>
      <Row gap='0.5rem' wrapItems>
        <Button onClick={copyLink}>
          <FaCopy aria-hidden /> Copy link
        </Button>
        <OpenLink as='a' href={url} target='_blank' rel='noreferrer'>
          <FaArrowUpRightFromSquare aria-hidden /> Open
        </OpenLink>
      </Row>
      <LinkText>{url}</LinkText>
      {embed && (
        <Row gap='0.5rem' wrapItems>
          <Button
            ghost
            aria-expanded={showQr}
            aria-controls={panelId}
            onClick={() => setPanel(showQr ? undefined : 'qr')}
          >
            <FaQrcode aria-hidden /> QR code
          </Button>
          <Button
            ghost
            aria-expanded={panel === 'embed'}
            aria-controls={panelId}
            onClick={() => setPanel(panel === 'embed' ? undefined : 'embed')}
          >
            <FaCode aria-hidden /> Embed
          </Button>
        </Row>
      )}
      <div id={panelId} hidden={!showQr && panel !== 'embed'}>
        {showQr && qr?.url === url && <QrImage src={qr.src} alt={qrAlt} />}
        {panel === 'embed' && embed}
      </div>
    </Column>
  );
}

const OpenLink = styled(ButtonSubtle)`
  line-height: normal;
  text-decoration: none;
`;

const QrImage = styled.img`
  display: block;
  margin-inline: auto;
  width: min(12rem, 100%);
  border-radius: ${p => p.theme.radius};
`;

const LinkText = styled.span`
  overflow-wrap: anywhere;
  user-select: all;
  font-size: 0.875rem;
  color: ${p => p.theme.colors.textLight};
`;
