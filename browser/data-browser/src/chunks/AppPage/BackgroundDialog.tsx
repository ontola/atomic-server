import { useEffect, useId, useRef, useState } from 'react';
import { styled } from 'styled-components';
import {
  Dialog,
  DialogActions,
  DialogContent,
  DialogTitle,
  useDialog,
} from '@tomic/resource-ui/components/Dialog/index';
import { Button } from '@tomic/ui/components/Button';
import { SimpleErrorBlock } from '@tomic/resource-ui/components/ErrorLook';

/** What a package says about its background work (`plugin.json`). */
export interface BackgroundDeclaration {
  intervalSeconds: number;
  reason: string;
  proxy?: { writeReason?: string };
}

interface BackgroundDialogProps {
  /** The plugin's name, as the person knows it. */
  app: string;
  /** The resource it will work on, by its title. */
  target: string;
  declared: BackgroundDeclaration;
  /** The service whose connection is handed over, if any. */
  platform?: string;
  /** The host of the integration proxy the server will call. */
  proxySite: string;
  /** Turns it on. Rejects with what to tell the person. */
  onAllow: (externalWrites: boolean) => Promise<void>;
  /** Told once, after the dialog has closed. */
  onClosed: (allowed: boolean) => void;
}

const every = (seconds: number): string => {
  const minutes = Math.max(1, Math.round(seconds / 60));

  return minutes === 1 ? 'every minute' : `every ${minutes} minutes`;
};

/**
 * A plugin asking to keep working while nobody has the page open.
 *
 * Drawn by this page rather than the plugin's frame: the person's click here
 * is the consent, so the frame must not be able to fake or word it. It says
 * what runs, where, as whom, how often and what it may reach; changing
 * things at the connected service is a separate choice, off by default.
 */
export function BackgroundDialog({
  app,
  target,
  declared,
  platform,
  proxySite,
  onAllow,
  onClosed,
}: BackgroundDialogProps): React.JSX.Element {
  const titleId = useId();
  const writesId = useId();
  const allowed = useRef(false);
  const [busy, setBusy] = useState(false);
  const [writes, setWrites] = useState(false);
  const [failure, setFailure] = useState<string>();
  const [dialogProps, show, close] = useDialog({
    onSuccess: () => onClosed(allowed.current),
    onCancel: () => onClosed(false),
  });

  useEffect(() => {
    show();
  }, [show]);

  const allow = () => {
    setBusy(true);
    setFailure(undefined);
    onAllow(writes)
      .then(() => {
        allowed.current = true;
        close(true);
      })
      .catch((e: Error) => {
        setBusy(false);
        setFailure(e.message);
      });
  };

  const writeReason = platform ? declared.proxy?.writeReason : undefined;

  return (
    <Dialog {...dialogProps} labelledBy={titleId} width='34rem'>
      <DialogTitle>
        <h1 id={titleId}>Let {app} work in the background?</h1>
      </DialogTitle>
      <DialogContent>
        <Lead>
          <strong>{app}</strong> wants to keep working on{' '}
          <strong>{target}</strong> when you are not here.
        </Lead>
        <Reason>{declared.reason}</Reason>
        <List>
          <li>
            It runs on this drive's server, {every(declared.intervalSeconds)},
            also when nobody has this page open.
          </li>
          <li>
            It acts with your rights: it can read and change what you and {app}{' '}
            may both change in this drive, and nothing else.
          </li>
          {platform && (
            <li>
              The server may read your {platform} account for it, through{' '}
              {proxySite}. {app} never sees your password or key.
            </li>
          )}
          <li>
            It stops when you turn it off here, when {app} is removed, or when
            you can no longer edit this.
          </li>
        </List>
        {writeReason && (
          <Choice htmlFor={writesId}>
            <input
              id={writesId}
              type='checkbox'
              checked={writes}
              onChange={e => setWrites(e.target.checked)}
              data-testid='background-external-writes'
            />
            <span>
              Also let it change things in {platform} while you are away.{' '}
              <Muted>{writeReason}</Muted>
            </span>
          </Choice>
        )}
        {failure && <SimpleErrorBlock>{failure}</SimpleErrorBlock>}
      </DialogContent>
      <DialogActions>
        <Button subtle onClick={() => close(false)} disabled={busy}>
          Not now
        </Button>
        <Button
          onClick={allow}
          loading={busy ? 'Turn on' : undefined}
          data-testid='background-allow'
        >
          Turn on
        </Button>
      </DialogActions>
    </Dialog>
  );
}

const Lead = styled.p`
  margin: 0 0 ${p => p.theme.size(2)};
`;

const Reason = styled.p`
  margin: 0 0 ${p => p.theme.size(3)};
  color: ${p => p.theme.colors.textLight};
`;

const List = styled.ul`
  margin: 0 0 ${p => p.theme.size(3)};
  padding-inline-start: 1.2rem;
  display: flex;
  flex-direction: column;
  gap: ${p => p.theme.size(1)};
`;

const Choice = styled.label`
  display: flex;
  gap: ${p => p.theme.size(2)};
  align-items: flex-start;
  margin-bottom: ${p => p.theme.size(2)};
  cursor: pointer;

  input {
    margin-top: 0.25em;
  }
`;

const Muted = styled.span`
  color: ${p => p.theme.colors.textLight};
`;
