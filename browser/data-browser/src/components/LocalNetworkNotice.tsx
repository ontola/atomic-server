import { useState, useSyncExternalStore, type JSX } from 'react';
import { styled } from 'styled-components';
import { heldLocalNetworkOrigins, onLocalNetworkChange } from '@tomic/lib';
import { Button } from '@tomic/ui/components/Button';
import { Column, Row } from '@tomic/ui/components/Row';
import { WarningBlock } from '@tomic/ui/components/WarningBlock';
import {
  allowLocalNetwork,
  requiresLocalNetworkPermission,
  useLocalNetworkBlocked,
} from '@helpers/localNetworkAccess';

/**
 * Explains the browser's local network prompt before we trigger it. Continue
 * allows Ollama's origin only.
 */
export function LocalNetworkNotice({ url }: { url: string | undefined }) {
  if (!useLocalNetworkBlocked(url)) return null;

  return (
    <WarningBlock>
      <Column gap='0.5rem'>
        <span role='status'>
          Ollama runs on your own computer. Your browser will ask whether this
          site may access other apps and services on this device. That is only
          used to talk to Ollama; nothing else on your network is scanned.
        </span>
        <div>
          <Button subtle onClick={() => allowLocalNetwork(url!)}>
            Continue
          </Button>
        </div>
      </Column>
    </WarningBlock>
  );
}

/**
 * Shown when the data on screen names an address on the person's own computer
 * or home network (a File uploaded on a desktop node, a drive's signalling
 * service) and the library held that request back. Allowing lets requests to
 * the origins shown go out, after which the browser asks its own question;
 * other origins stay held.
 */
export function HeldLocalNetworkNotice(): JSX.Element | null {
  const held = useSyncExternalStore(
    onLocalNetworkChange,
    heldLocalNetworkOrigins,
    heldLocalNetworkOrigins,
  );
  const [dismissed, setDismissed] = useState(false);
  const origins = held.filter(requiresLocalNetworkPermission);

  if (!origins.length || dismissed) return null;

  const hosts = [...new Set(origins.map(o => new URL(o).host))].join(', ');

  return (
    <Floating data-testid='local-network-notice'>
      <WarningBlock>
        <Column gap='0.5rem'>
          <strong>Allow access to your local network?</strong>
          <span role='status'>
            Something here lives on a server on your own computer or home
            network. To show it, your browser will ask whether this site may
            access other apps and services on this device. Only {hosts} will be
            contacted; nothing else on your network is scanned.
          </span>
          <Row gap='0.5rem' wrapItems>
            <Button onClick={() => allowLocalNetwork(...origins)}>
              Allow access
            </Button>
            <Button subtle onClick={() => setDismissed(true)}>
              Not now
            </Button>
          </Row>
        </Column>
      </WarningBlock>
    </Floating>
  );
}

const Floating = styled.div`
  position: fixed;
  z-index: 900;
  right: 1rem;
  bottom: 1rem;
  width: min(24rem, calc(100vw - 2rem));
  background-color: ${p => p.theme.colors.bg};
  border-radius: ${p => p.theme.radius};
  box-shadow: ${p => p.theme.boxShadowSoft};
`;
