import { useEffect, useEffectEvent, useState, type JSX } from 'react';
import {
  decodePairingEnvelope,
  isAtomicIdentifier,
  looksLikePairingUri,
} from '@tomic/lib';
import { useResource, useStore, useTitle } from '@tomic/react';
import { ConfirmationDialog } from '@tomic/resource-ui/components/ConfirmationDialog';
import {
  clearDeepLinkSink,
  setDeepLinkSink,
  type DeepLinkSource,
} from '../helpers/deepLinkQueue';
import { constructOpenURL } from '../helpers/navigation';
import { useNavigateWithTransition } from '../hooks/useNavigateWithTransition';
import { paths } from '../routes/paths';
import { usePairingFlow } from './pairing/PairingFlowProvider';

/** Legacy `atomic://open?subject=…` deep link. */
const OPEN_LINK_PREFIX = 'atomic://open';

/** `atomic://authorize-mcp?…`: `atomic-mcp connect --desktop` asking to be approved here. */
const AUTHORIZE_MCP_PREFIX = 'atomic://authorize-mcp';

function parseOpenLinkSubject(uri: string): string | null {
  if (!uri.startsWith(OPEN_LINK_PREFIX)) {
    return null;
  }

  try {
    return new URL(uri).searchParams.get('subject');
  } catch {
    return null;
  }
}

/**
 * Consumes deep links forwarded by the Tauri shell and routes them:
 *
 * - a node identifier (`atomic:node:…`, including query hints) asks whether to
 *   pair with that node, and starts pairing after the press
 * - any other Atomic identifier navigates to that resource
 * - legacy `atomic://open?subject=…` and `atomic://pair?…` still work
 *
 * A link can be opened by any page or app, so a pairing code that arrives as
 * one is never dialed by itself: the node it names would sync the drive this
 * device is on. Only a code the person entered in the app (`in-app`) starts
 * pairing directly, because the press there was the choice.
 */
export function PairingLinkHandler(): JSX.Element {
  const startPairing = usePairingFlow();
  const navigate = useNavigateWithTransition();
  const store = useStore();
  const [pending, setPending] = useState<PendingPairing>();

  const handleLink = useEffectEvent((uri: string, source: DeepLinkSource) => {
    if (uri.startsWith(OPEN_LINK_PREFIX)) {
      const subject = parseOpenLinkSubject(uri);

      if (subject) {
        navigate(constructOpenURL(subject));
      }

      return;
    }

    if (uri.startsWith(AUTHORIZE_MCP_PREFIX)) {
      try {
        // The consent page checks the server and the redirect itself.
        const { searchParams } = new URL(uri);

        navigate(`${paths.authorizeMcp}?${searchParams}`);
      } catch {
        // Not a link we can read: nothing to approve.
      }

      return;
    }

    if (looksLikePairingUri(uri)) {
      const node = source === 'external' ? pairingNode(uri) : undefined;

      if (node) {
        setPending({ uri, node, drive: store.getSyncStatus().drive });
      } else {
        // Entered in the app, or not readable as a code: the flow then
        // reports that without dialing anything.
        startPairing(uri);
      }

      return;
    }

    const identifier = uri.split(/[?#]/)[0];

    if (isAtomicIdentifier(identifier)) {
      navigate(constructOpenURL(identifier));
    }
  });

  useEffect(() => {
    const sink = (uri: string, source: DeepLinkSource) =>
      handleLink(uri, source);
    setDeepLinkSink(sink);

    return () => clearDeepLinkSink(sink);
  }, []);

  if (!pending) {
    return <></>;
  }

  const shortId = shortNodeId(pending.node);

  return (
    <ConfirmationDialog
      show
      title={`Pair with ${shortId}?`}
      confirmLabel='Pair'
      bindShow={open => {
        if (!open) setPending(undefined);
      }}
      onConfirm={() => startPairing(pending.uri, { drive: pending.drive })}
    >
      {pending.drive ? (
        <DriveScope drive={pending.drive} />
      ) : (
        <p>It will be remembered as one of your devices.</p>
      )}
      <p>
        Only pair with a device that is yours. Check that its node ID starts
        with the same characters.
      </p>
    </ConfirmationDialog>
  );
}

interface PendingPairing {
  uri: string;
  /** The node the code names, `atomic:node:<hex>`. */
  node: string;
  /** The drive a sync would be of, fixed when the link arrived. */
  drive?: string;
}

/** The node a pairing code names, or undefined when it cannot be read. */
function pairingNode(uri: string): string | undefined {
  try {
    return decodePairingEnvelope(uri).node;
  } catch {
    return undefined;
  }
}

/** The start of a node ID, short enough to compare by eye. */
function shortNodeId(node: string): string {
  const id = node.slice(node.lastIndexOf(':') + 1);

  return id.length <= 12 ? id : `${id.slice(0, 12)}…`;
}

function DriveScope({ drive }: { drive: string }): JSX.Element {
  const resource = useResource(drive);
  const [title] = useTitle(resource);

  return <p>It can read and change {title}.</p>;
}
