import { useCallback, useId, useState, type JSX } from 'react';
import { styled } from 'styled-components';
import {
  isLoopbackHost,
  unknownSubject,
  useCanWrite,
  useResource,
  useStore,
  useTitle,
  type GrantLevel,
} from '@tomic/react';
import { FaKey } from 'react-icons/fa6';
import { Button } from '@tomic/ui/components/Button';
import { Column } from '@tomic/ui/components/Row';
import { WarningBlock } from '@tomic/ui/components/WarningBlock';
import { Input, LabelStyled } from '@tomic/ui/components/forms/InputStyles';
import { RadioInput } from '@tomic/ui/components/forms/RadioInput';
import { CodeBlock } from '@tomic/resource-ui/components/CodeBlock';
import { ConfirmationDialog } from '@tomic/resource-ui/components/ConfirmationDialog';
import {
  Dialog,
  DialogActions,
  DialogContent,
  DialogTitle,
  useDialog,
} from '@tomic/resource-ui/components/Dialog/index';
import { ResourceSelector } from '@tomic/resource-ui/components/forms/ResourceSelector/index';
import { ErrorLook } from './ErrorLook';
import { HostingHint } from './HostingHint';
import { useSettings } from '../helpers/AppSettings';
import {
  createKey,
  placeHasServer,
  type CreatedKey,
} from '../helpers/createKey';
import { unnamedAppLabel } from '../helpers/connectedApps';
import { usePrivateDrive } from '../hooks/usePrivateDrive';

interface CreateKeyDialogProps {
  /** The place the key is for. Without it the person picks one. */
  target?: string;
  /** Runs when a key was made, before its secret is copied. */
  onCreated?: () => void;
  subtle?: boolean;
}

/** The key that was just made, with the place it was made for. */
type NewKey = CreatedKey & { target: string };

/**
 * "Create key": a button and the dialog behind it. Makes a key of its own with
 * rights on one place, for a script or service, and shows its secret once. The
 * secret lives in this component's state and is gone when the dialog closes.
 */
export function CreateKeyDialog({
  target,
  onCreated,
  subtle,
}: CreateKeyDialogProps): JSX.Element {
  const titleId = useId();
  const [created, setCreated] = useState<NewKey>();
  const [copied, setCopied] = useState(false);
  const [busy, setBusy] = useState(false);
  const [confirmClose, setConfirmClose] = useState(false);
  const bindShow = useCallback((open: boolean) => {
    if (open) return;
    setCreated(undefined);
    setCopied(false);
  }, []);
  const [dialogProps, show, close, isOpen] = useDialog({ bindShow });

  const requestClose = () => {
    // Closing now would lose the secret of a key that is being made.
    if (busy) return;

    if (created && !copied) {
      setConfirmClose(true);
    } else {
      close();
    }
  };

  return (
    <>
      <Button subtle={subtle} onClick={show} data-test='create-key-open'>
        <FaKey /> Create key
      </Button>
      <Dialog
        {...dialogProps}
        onClose={requestClose}
        disableLightDismiss={busy}
        width='36rem'
        labelledBy={titleId}
      >
        {isOpen &&
          (created ? (
            <ShowKey
              titleId={titleId}
              created={created}
              onCopied={() => setCopied(true)}
              onDone={requestClose}
            />
          ) : (
            <KeyForm
              titleId={titleId}
              preset={target}
              busy={busy}
              setBusy={setBusy}
              onCancel={requestClose}
              onCreated={key => {
                setCreated(key);
                onCreated?.();
              }}
            />
          ))}
      </Dialog>
      <ConfirmationDialog
        title='Close without copying?'
        confirmLabel='Close'
        show={confirmClose}
        bindShow={setConfirmClose}
        onConfirm={() => close()}
      >
        <p>
          You have not copied the key yet, and it cannot be shown again. If you
          close now, revoke it and make a new one.
        </p>
      </ConfirmationDialog>
    </>
  );
}

function KeyForm({
  titleId,
  preset,
  busy,
  setBusy,
  onCancel,
  onCreated,
}: {
  titleId: string;
  preset?: string;
  busy: boolean;
  setBusy: (busy: boolean) => void;
  onCancel: () => void;
  onCreated: (key: NewKey) => void;
}): JSX.Element {
  const store = useStore();
  const id = useId();
  const { drive } = useSettings();
  const { privateDrive, loading: homeLoading } = usePrivateDrive();
  const home = privateDrive ?? drive;
  const [name, setName] = useState('');
  const [target, setTarget] = useState(preset);
  const [level, setLevel] = useState<GrantLevel>('read');
  const [error, setError] = useState<string>();

  const place = useResource(target ?? unknownSubject);
  const canWrite = useCanWrite(place);
  const placeReady = !!target && !place.loading && !place.error;
  const noServer = placeReady && !placeHasServer(store, target);
  const ready =
    placeReady &&
    !noServer &&
    canWrite &&
    !!name.trim() &&
    !!home &&
    !homeLoading;

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!ready || busy) return;

    setBusy(true);
    setError(undefined);

    try {
      const key = await createKey(store, {
        name: name.trim(),
        target,
        level,
        home,
      });
      onCreated({ ...key, target });
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }

    setBusy(false);
  };

  return (
    <>
      <DialogTitle>
        <h1 id={titleId}>Create key</h1>
      </DialogTitle>
      <DialogContent>
        <form id={`${id}-form`} onSubmit={handleSubmit}>
          <Column gap='1.25rem'>
            <Muted>
              For a script or service that works in one place. This makes a new
              key, separate from your own account.
            </Muted>
            <div>
              <LabelStyled htmlFor={`${id}-name`}>Name</LabelStyled>
              <Input
                id={`${id}-name`}
                value={name}
                onChange={e => setName(e.target.value)}
                placeholder='For example: GitHub Action'
                autoComplete='off'
                maxLength={100}
                required
                disabled={busy}
                data-dialog-autofocus
              />
            </div>
            <Column gap='0.5rem'>
              <div>
                <LabelStyled as='span'>Where</LabelStyled>
                <ResourceSelector
                  setSubject={setTarget}
                  value={target}
                  hideCreateOption
                  disabled={busy}
                />
              </div>
              {noServer ? (
                <div role='status' data-test='create-key-no-server'>
                  <WarningBlock>
                    <div>
                      No server hosts this drive, so a script cannot reach it. A
                      key only works in a drive that a server hosts.
                    </div>
                    <HostingHint
                      reason='own-server'
                      drive={store.driveOfSubject(target)}
                    />
                  </WarningBlock>
                </div>
              ) : placeReady && !canWrite ? (
                <Muted role='status'>
                  You can only make a key for a place you can edit.
                </Muted>
              ) : (
                <Muted>The key works here and in everything below it.</Muted>
              )}
            </Column>
            <Rights role='radiogroup' aria-labelledby={`${id}-rights`}>
              <LabelStyled as='span' id={`${id}-rights`}>
                What can the key do?
              </LabelStyled>
              <Right
                name={`${id}-level`}
                checked={level === 'read'}
                onSelect={() => setLevel('read')}
                disabled={busy}
                label='Read only'
              />
              <Right
                name={`${id}-level`}
                checked={level === 'append'}
                onSelect={() => setLevel('append')}
                disabled={busy}
                label='Read and add'
                note='Cannot change or delete what is already there. It can change and delete what it added itself, and what others later put inside that.'
              />
              <Right
                name={`${id}-level`}
                checked={level === 'write'}
                onSelect={() => setLevel('write')}
                disabled={busy}
                label='Read and edit'
                note='Can also change and delete everything there, and change who has access.'
              />
            </Rights>
            {error && <ErrorLook role='alert'>{error}</ErrorLook>}
          </Column>
        </form>
      </DialogContent>
      <DialogActions>
        <Button subtle onClick={onCancel} disabled={busy}>
          Cancel
        </Button>
        <Button
          type='submit'
          form={`${id}-form`}
          disabled={!ready || busy}
          loading={busy ? 'Creating' : undefined}
          data-test='create-key-submit'
        >
          Create key
        </Button>
      </DialogActions>
    </>
  );
}

function Right({
  name,
  checked,
  onSelect,
  disabled,
  label,
  note,
}: {
  name: string;
  checked: boolean;
  onSelect: () => void;
  disabled: boolean;
  label: string;
  note?: string;
}): JSX.Element {
  const noteId = useId();

  return (
    <div>
      <RadioInput
        name={name}
        checked={checked}
        onChange={onSelect}
        disabled={disabled}
        aria-describedby={note ? noteId : undefined}
      >
        {label}
      </RadioInput>
      {note && <Note id={noteId}>{note}</Note>}
    </div>
  );
}

function ShowKey({
  titleId,
  created,
  onCopied,
  onDone,
}: {
  titleId: string;
  created: NewKey;
  onCopied: () => void;
  onDone: () => void;
}): JSX.Element {
  const store = useStore();
  const [title] = useTitle(useResource(created.target));
  const server = store.serverForSubject(created.target);
  const local =
    URL.canParse(server) && isLoopbackHost(new URL(server).hostname);

  return (
    <>
      <DialogTitle>
        <h1 id={titleId}>Copy your key</h1>
      </DialogTitle>
      <DialogContent>
        <Column gap='1.25rem'>
          <Notice>
            <strong>You will see this key only once.</strong> It is not the key
            of your own account.
          </Notice>
          <CopyField
            label='Key'
            value={created.secret}
            onCopy={onCopied}
            testId='create-key-secret'
          />
          <CopyField
            label={`Address of ${title}`}
            value={created.target}
            testId='create-key-address'
          />
          <CopyField label='Server' value={server} testId='create-key-server' />
          {local && (
            <Muted>
              This server runs on this computer, so only scripts on this
              computer can reach it.
            </Muted>
          )}
          {!created.named && (
            <Muted role='status'>
              The name could not be saved. Your list calls this key{' '}
              <strong>{unnamedAppLabel(created.subject)}</strong>.
            </Muted>
          )}
          <Muted>
            Lost or leaked? Revoke it under Apps and keys in your account
            settings and make a new one.
          </Muted>
        </Column>
      </DialogContent>
      <DialogActions>
        <Button onClick={onDone} data-test='create-key-done'>
          Done
        </Button>
      </DialogActions>
    </>
  );
}

function CopyField({
  label,
  value,
  onCopy,
  testId,
}: {
  label: string;
  value: string;
  onCopy?: () => void;
  testId: string;
}): JSX.Element {
  const id = useId();

  return (
    <div role='group' aria-labelledby={id} data-test={testId}>
      <LabelStyled as='span' id={id}>
        {label}
      </LabelStyled>
      <Code content={value} wordWrap onCopy={onCopy} />
    </div>
  );
}

const Code = styled(CodeBlock)`
  margin: 0;
  padding: 0.6rem;
  padding-inline-end: 3.5rem;
  overflow-wrap: anywhere;
`;

const Muted = styled.p`
  margin: 0;
  color: ${p => p.theme.colors.textLight};
`;

const Note = styled(Muted)`
  /* Under the label, past the radio button. */
  margin-inline-start: calc(1em + 0.5rem);
  font-size: 0.9rem;
`;

const Notice = styled.p`
  margin: 0;
  padding: 0.75rem 1rem;
  border-radius: ${p => p.theme.radius};
  background-color: ${p => p.theme.colors.mainSelectedBg};
`;

const Rights = styled.div`
  display: flex;
  flex-direction: column;
  gap: 0.75rem;
`;
