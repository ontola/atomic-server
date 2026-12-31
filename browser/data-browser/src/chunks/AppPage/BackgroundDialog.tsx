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
import { Checkbox } from '@tomic/ui/components/forms/Checkbox';
import { SimpleErrorBlock } from '@tomic/resource-ui/components/ErrorLook';
import { getAppLocale } from '@tomic/resource-ui/helpers/appLocale';

/** What a package says about its background work (`plugin.json`). */
export interface BackgroundDeclaration {
  intervalSeconds: number;
  reason: string;
  proxy?: { writeReason?: string };
  /** The hosts it may copy files from, and save what is shown from. */
  importHosts?: string[];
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

/** "5 minutes", in the person's language. */
const minutes = (seconds: number): string => {
  const count = Math.max(1, Math.round(seconds / 60));
  const options = {
    style: 'unit',
    unit: 'minute',
    unitDisplay: 'long',
  } as const;

  try {
    return new Intl.NumberFormat(getAppLocale(), options).format(count);
  } catch {
    return new Intl.NumberFormat(undefined, options).format(count);
  }
};

/** A package's name as a title: `syncables` reads as "Syncables". */
const cased = (name: string): string =>
  name.charAt(0).toLocaleUpperCase() + name.slice(1);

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
  // What the person connected is the service: that is the name they know,
  // not the package's.
  const actor = platform ?? cased(app);
  const who = <strong>{actor}</strong>;
  const what = <strong>{target}</strong>;
  const every = minutes(declared.intervalSeconds);

  return (
    <Dialog {...dialogProps} labelledBy={titleId} width='34rem'>
      <DialogTitle>
        <h1 id={titleId}>Let {actor} work in the background?</h1>
      </DialogTitle>
      <DialogContent>
        <Lead>
          {who} keeps working on {what} when you are away.
          <br />
          <Muted>{declared.reason}</Muted>
        </Lead>
        {writeReason && (
          <Choice htmlFor={writesId}>
            <Checkbox
              id={writesId}
              checked={writes}
              onChange={setWrites}
              data-testid='background-external-writes'
            />
            <span>
              Also change things in {platform}. <Muted>{writeReason}</Muted>
            </span>
          </Choice>
        )}
        <List>
          <li>It runs on this drive's server, every {every}.</li>
          <li>It acts with your rights in this drive, and nothing more.</li>
          {platform && (
            <li>
              It reaches {platform} through {proxySite} and never sees your
              password.
            </li>
          )}
          {declared.importHosts?.length ? (
            <li>
              It can contact {declared.importHosts.join(', ')}, to copy files
              and show what is there.
            </li>
          ) : (
            <li>It saves nothing that is loaded from other servers.</li>
          )}
          <li>
            It stops when you turn it off, when the plugin is removed, or when
            you can no longer edit this.
          </li>
          <li>
            After a pause, for a new version for instance, it stays off until
            you turn it on again.
          </li>
        </List>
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
  margin: 0 0 ${p => p.theme.size(4)};
`;

const List = styled.ul`
  margin: 0 0 ${p => p.theme.size(2)};
  font-size: 0.9em;
  color: ${p => p.theme.colors.textLight};

  li {
    margin-bottom: ${p => p.theme.size(1)};
  }
`;

const Choice = styled.label`
  display: flex;
  gap: ${p => p.theme.size(2)};
  align-items: flex-start;
  margin-bottom: ${p => p.theme.size(4)};
  cursor: pointer;

  input {
    margin-top: 0.2em;
  }
`;

const Muted = styled.span`
  color: ${p => p.theme.colors.textLight};
`;
