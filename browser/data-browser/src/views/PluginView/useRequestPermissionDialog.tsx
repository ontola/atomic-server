import React, { useState, useRef, useEffect } from 'react';
import { Dialog, useDialog } from '@tomic/resource-ui/components/Dialog/index';
import { Column } from '@tomic/ui/components/Row';
import { Checkbox, CheckboxLabel } from '@tomic/ui/components/forms/Checkbox';
import { ResourceInline } from '@tomic/resource-ui/views/ResourceInline/index';
import { Button } from '@tomic/ui/components/Button';

import { server, useResource, useTitle } from '@tomic/react';
import { styled } from 'styled-components';
import { useStoredPluginGrants } from './useStoredPluginGrants';

export type RequestPermissionFn = (subject: string) => Promise<boolean>;

/**
 * Returns a function to ask the user for permissions for a resource. If the plugin was already given permission it will resolve to true.
 */
// Due to the way React works we need a lot of refs to keep a consistent queueing behavior for all the popups.
export function useRequestPermissionDialog(
  plugin: string,
  type: 'read' | 'write' | 'contact',
  installation: string,
  /**
   * Set for a drive app: the drive it is in. Its questions are about a place
   * with everything in it, and never about all places at once.
   */
  appDrive?: string,
): {
  request: RequestPermissionFn;
  dialog: React.ReactNode;
  has: (subject: string) => boolean;
  granted: () => string[];
  /** Allows `subject` because the person chose it, so without a question. */
  grant: (subject: string) => void;
} {
  // For `contact` every `subject` here is the origin of a server.
  const [show, setShow] = useState(false);
  const [requestedSubject, setRequestedSubject] = useState<string | undefined>(
    undefined,
  );
  // Track the 'allow all' checkbox state here to easily reset it between requests
  const [allowAll, setAllowAll] = useState(false);

  const { grants: permissions, setGrants: setPermissions } =
    useStoredPluginGrants(installation, type, appDrive);

  // Keep a ref to permissions to access the latest value in the queue processing logic
  const permissionsRef = useRef(permissions);
  useEffect(() => {
    permissionsRef.current = permissions;
  }, [permissions]);

  const queueRef = useRef<{ subject: string; resolve: (v: boolean) => void }[]>(
    [],
  );
  const resolverRef = useRef<((value: boolean) => void) | undefined>(undefined);

  useEffect(
    () => () => {
      resolverRef.current?.(false);
      resolverRef.current = undefined;
      for (const request of queueRef.current.splice(0)) request.resolve(false);
    },
    [],
  );

  const processQueue = () => {
    if (resolverRef.current) {
      // Already processing a request
      return;
    }

    // Process the queue iteratively to avoid recursion linter errors
    // and skip already allowed subjects
    while (true) {
      const next = queueRef.current.shift();

      if (!next) {
        setRequestedSubject(undefined);
        setShow(false);

        return;
      }

      // Check if the subject is already allowed
      if (
        permissionsRef.current.allowAll ||
        permissionsRef.current.allowed.includes(next.subject)
      ) {
        next.resolve(true);
        continue;
      }

      setRequestedSubject(next.subject);
      setAllowAll(false); // Reset checkbox for each new request
      resolverRef.current = next.resolve;
      setShow(true);
      break;
    }
  };

  const requestPermission = (subject: string): Promise<boolean> => {
    // Immediate check before queuing
    if (
      permissionsRef.current.allowAll ||
      permissionsRef.current.allowed.includes(subject)
    ) {
      return Promise.resolve(true);
    }

    return new Promise<boolean>(resolve => {
      queueRef.current.push({ subject, resolve });
      processQueue();
    });
  };

  const handleGrantResult = (grantResult: ScopeGrantResult) => {
    let nextPermissions = permissionsRef.current;

    if (grantResult.allowAll) {
      nextPermissions = {
        ...nextPermissions,
        allowAll: true,
        allowed: [],
      };
      setPermissions(nextPermissions);
      permissionsRef.current = nextPermissions;

      // Resolve all pending requests in the queue as true
      queueRef.current.forEach(item => item.resolve(true));
      queueRef.current = [];
    } else if (grantResult.allowed) {
      nextPermissions = {
        ...nextPermissions,
        allowAll: false,
        allowed: [...nextPermissions.allowed, grantResult.subject],
      };
      setPermissions(nextPermissions);
      permissionsRef.current = nextPermissions;
    }

    const resolve = resolverRef.current;
    resolverRef.current = undefined;
    resolve?.(grantResult.allowed);

    // Move to the next request in the queue
    processQueue();
  };

  const has = (subject: string) =>
    permissionsRef.current.allowAll ||
    permissionsRef.current.allowed.includes(subject);

  const grant = (subject: string) => {
    if (has(subject)) return;
    const next = {
      ...permissionsRef.current,
      allowed: [...permissionsRef.current.allowed, subject],
    };
    setPermissions(next);
    permissionsRef.current = next;
  };

  const dialog =
    type === 'contact' ? (
      <ContactDialog
        app={plugin}
        origin={show ? requestedSubject : undefined}
        onAnswer={allowed =>
          handleGrantResult({
            subject: requestedSubject!,
            allowed,
            allowAll: false,
          })
        }
      />
    ) : (
      <RequestPermissionDialog
        wholePlace={appDrive !== undefined}
        plugin={plugin}
        show={show}
        subject={requestedSubject}
        allowAll={allowAll}
        setAllowAll={setAllowAll}
        onResult={handleGrantResult}
        bindShow={setShow}
        type={type}
      />
    );

  return {
    request: requestPermission,
    dialog,
    has,
    granted: () => permissionsRef.current.allowed,
    grant,
  };
}

interface ScopeGrantResult {
  subject: string;
  allowed: boolean;
  allowAll: boolean;
}

interface RequestPermissionDialogProps {
  plugin: string;
  subject?: string;
  onResult: (result: ScopeGrantResult) => void;
  show: boolean;
  bindShow: (show: boolean) => void;
  allowAll: boolean;
  setAllowAll: (allowAll: boolean) => void;
  type: 'read' | 'write';
  wholePlace: boolean;
}

const RequestPermissionDialog = ({
  wholePlace,
  plugin,
  subject,
  onResult,
  show,
  bindShow,
  allowAll,
  setAllowAll,
  type,
}: RequestPermissionDialogProps) => {
  const [dialogProps, showDialog, closeDialog] = useDialog({
    bindShow,
    onCancel: () =>
      onResult({ subject: subject!, allowed: false, allowAll: false }),
    onSuccess: () => onResult({ subject: subject!, allowed: true, allowAll }),
  });

  useEffect(() => {
    if (show) {
      showDialog();
    }
  }, [show, showDialog, subject]);

  const title = type === 'read' ? 'Read Request' : 'Write Request';
  const checkboxLabel =
    type === 'read'
      ? 'Allow all reads done by this app'
      : 'Allow all writes done by this app';

  return (
    <Dialog {...dialogProps}>
      <Dialog.Title>
        <h1>{title}</h1>
      </Dialog.Title>
      <Dialog.Content>
        <Column>
          {wholePlace && subject ? (
            <WholePlace app={plugin} subject={subject} />
          ) : type === 'read' ? (
            <p>
              <strong>{plugin}</strong> wants to read a resource that is not
              contained in the current scope.
            </p>
          ) : (
            <p>
              <strong>{plugin}</strong> wants to modify a resource that is not
              contained in the current scope.
            </p>
          )}
          {!wholePlace && subject && <ResourceInline subject={subject} />}
          {!wholePlace && (
            <CheckboxLabel>
              <Checkbox checked={allowAll} onChange={setAllowAll} />
              {checkboxLabel}
            </CheckboxLabel>
          )}
        </Column>
      </Dialog.Content>
      <Dialog.Actions>
        <Button subtle onClick={() => closeDialog(false)}>
          Deny
        </Button>
        <Button onClick={() => closeDialog(true)}>Allow</Button>
      </Dialog.Actions>
    </Dialog>
  );
};

/** A server as a person knows it: its host, and how, if that is not https. */
export const serverName = (origin: string): string =>
  origin.replace(/^https:\/\//, '');

/** Asks whether `app` may make Atomic contact the server at `origin`. */
export function ContactDialog({
  app,
  origin,
  onAnswer,
}: {
  app: string;
  /** Without one there is no question. */
  origin: string | undefined;
  onAnswer: (allowed: boolean) => void;
}): React.JSX.Element {
  const [dialogProps, showDialog, closeDialog] = useDialog({
    onCancel: () => onAnswer(false),
    onSuccess: () => onAnswer(true),
  });

  useEffect(() => {
    if (origin) showDialog();
  }, [origin, showDialog]);

  // It fades out after the answer, so it keeps what it asked until then.
  const [asked, setAsked] = useState(origin);
  if (origin && origin !== asked) setAsked(origin);

  return (
    <Dialog {...dialogProps}>
      {asked && (
        <>
          <Dialog.Title>
            <Question>
              Let “{app}” contact {serverName(asked)}?
            </Question>
          </Dialog.Title>
          <Dialog.Content>
            <Column>
              <Text>It can send that server what it knows.</Text>
              <Text>
                You can take this back later: choose “What it can read and
                change” in the menu of the app.
              </Text>
            </Column>
          </Dialog.Content>
          <Dialog.Actions>
            <Button subtle onClick={() => closeDialog(false)}>
              Deny
            </Button>
            <Button onClick={() => closeDialog(true)}>Allow</Button>
          </Dialog.Actions>
        </>
      )}
    </Dialog>
  );
}

/** What a drive app asks to read: one place, with everything in it. */
function WholePlace({
  app,
  subject,
}: {
  app: string;
  subject: string;
}): React.JSX.Element {
  const resource = useResource(subject);
  const [title] = useTitle(resource);

  return (
    <>
      {resource.hasClasses(server.classes.drive) ? (
        <Text>
          “{app}” wants to read the whole drive “{title}”, with everything in
          it.
        </Text>
      ) : (
        <Text>
          “{app}” wants to read “{title}” and everything in it.
        </Text>
      )}
      <ResourceInline subject={subject} />
      <Text>
        You can take this back later: choose “What it can read and change” in
        the menu of the app.
      </Text>
    </>
  );
}

const Text = styled.p`
  margin: 0;
  overflow-wrap: anywhere;
`;

/** The name of a host is one long word. */
const Question = styled.h1`
  overflow-wrap: anywhere;
`;
