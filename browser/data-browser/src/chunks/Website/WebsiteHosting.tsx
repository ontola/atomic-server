import { useCustomContextItems } from '@components/ResourceContextMenu';
import {
  Dialog,
  DialogTitle,
  DialogContent,
  useDialog,
} from '@tomic/resource-ui/components/Dialog/index';
import { useCallback, useMemo, useEffect, useRef, useState } from 'react';
import styled from 'styled-components';
import toast from 'react-hot-toast';
import { useStore, type Resource } from '@tomic/react';
import { Button, ButtonSubtle } from '@tomic/ui/components/Button';
import Field from '@tomic/resource-ui/components/forms/Field';
import { getAppLocale } from '@tomic/resource-ui/helpers/appLocale';
import { ConfirmationDialog } from '@tomic/resource-ui/components/ConfirmationDialog';
import { Column, Row } from '@tomic/ui/components/Row';
import { PageActionButton } from '@components/PageActions';
import { ShareLink } from '@components/ShareLink';
import { saveWebsiteRelease, type WebsiteDraft } from './websiteExport';
import { WebsiteNeedsHosting } from './WebsiteNeedsHosting';
import { WebsiteShownList } from './WebsiteShownList';
import {
  itemsToConfirm,
  publishedItems,
  type ItemToConfirm,
} from './websiteShown';
import {
  hostingRequest,
  HostingUnavailableError,
  sameWebsiteOutput,
  type WebsitePackage,
  type HostingStatus,
} from './hostingClient';

export function WebsiteHosting({
  resource,
  draft,
  refreshing,
  canWrite,
  isBroken = false,
  onProblem,
}: {
  resource: Resource;
  draft?: WebsiteDraft;
  /** The draft may be a version behind, or is still being worked on. */
  refreshing: boolean;
  canWrite: boolean;
  /** The website has errors, so it cannot go online. */
  isBroken?: boolean;
  /** Whether it is online could not be found out (empty: it could). */
  onProblem(message: string): void;
}) {
  const store = useStore();
  const project = resource.subject;
  const [versionsDialog, showVersions] = useDialog();
  const [onlineDialog, showOnline, , onlineOpen] = useDialog();
  const [
    needsHostingDialog,
    showNeedsHosting,
    closeNeedsHosting,
    needsHostingOpen,
  ] = useDialog();
  /** Why this website cannot be published here, if it cannot. */
  const [hostingOff, setHostingOff] =
    useState<HostingUnavailableError['reason']>();
  const [status, setStatus] = useState<HostingStatus>();
  const [published, setPublished] = useState<{
    id: string;
    package: WebsitePackage;
  }>();
  const publishedCache = useRef<
    { id: string; package: WebsitePackage } | undefined
  >(undefined);
  const [busy, setBusy] = useState(false);
  const [publishing, setPublishing] = useState(false);
  /** Asked before `draft` goes online: exactly that one, whatever comes after. */
  const [asked, setAsked] = useState<{
    draft: WebsiteDraft;
    status: HostingStatus;
    items: ItemToConfirm[];
  }>();
  const [previous, setPrevious] = useState('');
  const [statusError, setStatusError] = useState('');
  const reportedStatusError = useRef('');
  useEffect(() => onProblem(statusError), [onProblem, statusError]);
  useEffect(() => {
    if (busy) return;
    let active = true;
    let sequence = 0;

    const refresh = () => {
      const request = ++sequence;
      hostingRequest<HostingStatus>(store, project)
        .then(async value => {
          const id = value.state?.active;
          const snapshot = id
            ? publishedCache.current?.id === id
              ? publishedCache.current
              : {
                  id,
                  package: await hostingRequest<WebsitePackage>(
                    store,
                    project,
                    `/preview/${id}`,
                  ),
                }
            : undefined;

          if (active && request === sequence) {
            publishedCache.current = snapshot;
            setPublished(snapshot);
            setStatus(value);
            setHostingOff(undefined);
            // The person may just have arranged a server in another tab.
            closeNeedsHosting();
            setStatusError('');
            reportedStatusError.current = '';
          }
        })
        .catch(error => {
          if (!active || request !== sequence) return;
          const off =
            error instanceof HostingUnavailableError ? error.reason : undefined;
          setHostingOff(off);

          if (off) {
            setStatus(undefined);
            setStatusError('');
            reportedStatusError.current = '';

            return;
          }

          const failure = new Error(
            `Could not load website hosting status: ${error instanceof Error ? error.message : String(error)}`,
            { cause: error },
          );
          setStatusError(failure.message);

          if (reportedStatusError.current !== failure.message) {
            reportedStatusError.current = failure.message;
            store.notifyError(failure);
          }
        });
    };

    refresh();
    window.addEventListener('focus', refresh);

    return () => {
      active = false;
      window.removeEventListener('focus', refresh);
    };
  }, [store, project, busy, closeNeedsHosting]);

  const run = useCallback(
    async (action: () => Promise<void>) => {
      setBusy(true);

      try {
        await action();
      } catch (error) {
        store.notifyError(error);
      }

      setBusy(false);
    },
    [store],
  );

  const activate = useCallback(
    async (deployment: string | null, current: HostingStatus) => {
      if (!current.state) throw new Error('No website version is available.');
      const next = await hostingRequest<HostingStatus>(
        store,
        project,
        '/activate',
        {
          expectedRevision: current.state.revision,
          deployment,
        },
      );
      setStatus(next);
    },
    [store, project],
  );

  const menuItems = useMemo(
    () => [
      {
        id: 'website-versions',
        label: 'Website versions',
        helper: 'Preview, restore and inspect publication history',
        disabled: !status?.state?.deployments.length,
        onClick: showVersions,
      },
      {
        id: 'website-unpublish',
        label: 'Unpublish website',
        disabled: busy || !canWrite || !status?.state?.active,
        onClick: () => {
          if (status) void run(() => activate(null, status));
        },
      },
    ],
    [status, showVersions, busy, canWrite, run, activate],
  );
  useCustomContextItems(menuItems);

  const online = publishedItems(
    published && published.id === status?.state?.active
      ? published.package.metadata?.shown
      : undefined,
  );

  /** Publishes at once, unless there is something to ask first. */
  const publish = async () => {
    if (!draft || !status) return;
    setPublishing(true);
    await run(async () => {
      const items = await itemsToConfirm(store, resource, draft.shown, online);
      if (items.length) setAsked({ draft, status, items });
      else await upload(draft, status);
    });
    setPublishing(false);
  };

  const publishAsked = async () => {
    if (!asked) return;
    setPublishing(true);
    await run(() => upload(asked.draft, asked.status));
    setPublishing(false);
  };

  const upload = async (version: WebsiteDraft, before: HostingStatus) => {
    const uploaded = await saveWebsiteRelease(
      store,
      store.getDrive()!,
      resource,
      version,
    );
    setStatus(uploaded);
    const alreadyUploaded = before.state?.deployments.includes(
      uploaded.deployment!,
    );
    const expected = (before.state?.revision ?? 0) + (alreadyUploaded ? 0 : 1);

    if (uploaded.state?.revision !== expected) {
      throw new Error(
        'Someone else changed this website. Check the live site before updating again.',
      );
    }

    await activate(uploaded.deployment!, uploaded);

    if (before.state?.active) toast.success('Website updated');
    else showOnline();
  };

  const currentPackage: WebsitePackage | undefined = draft && {
    version: 1,
    files: draft.files,
    assets: Object.fromEntries(
      Object.entries(draft.assets ?? {}).map(([path, asset]) => [
        path,
        asset.hash,
      ]),
    ),
  };
  const live = status?.state?.active;
  // Only a difference that was seen: until both sides are known, a published
  // website shows no Update button that could vanish again.
  const changed =
    !!live &&
    published?.id === live &&
    !!currentPackage &&
    !sameWebsiteOutput(currentPackage, published.package);
  const blocked =
    busy ||
    !canWrite ||
    !status ||
    !draft ||
    refreshing ||
    isBroken ||
    !!statusError;
  const state = status?.state;
  const deployments = state?.deployments ?? [];
  /** A version is known by when it was made. */
  const madeAt = (deployment: string) =>
    showTime(
      state?.versions?.[deployment] ??
        state?.history.find(entry => entry.deployment === deployment)?.at,
    );

  return (
    <>
      {live && !changed ? null : (
        <PageActionButton
          subtle={!status && !hostingOff}
          disabled={hostingOff ? !canWrite : blocked}
          loading={publishing ? 'Publishing…' : undefined}
          onClick={hostingOff ? showNeedsHosting : publish}
        >
          {live ? 'Update' : 'Publish'}
        </PageActionButton>
      )}
      {live && (
        <PageActionButton subtle onClick={showOnline}>
          <Dot aria-hidden />
          Online
        </PageActionButton>
      )}
      <Dialog {...onlineDialog} width='30rem'>
        {onlineOpen && status && (
          <>
            <DialogTitle>
              <h1>Your website is online</h1>
            </DialogTitle>
            <DialogContent>
              <p>Anyone with this link can open it.</p>
              <ShareLink
                url={status.url}
                qrAlt='QR code for the website link'
              />
              {!!online?.length && (
                <details>
                  <summary>What is on this website</summary>
                  <WebsiteShownList items={online} />
                </details>
              )}
              {canWrite && (
                <Muted>
                  Changes you make stay private until you click Update.
                </Muted>
              )}
            </DialogContent>
          </>
        )}
      </Dialog>
      {asked && (
        <ConfirmationDialog
          show
          title='This becomes public'
          confirmLabel='Publish'
          onConfirm={publishAsked}
          bindShow={isOpen => {
            if (!isOpen) setAsked(undefined);
          }}
        >
          <p>
            Anyone with the link to your website can then read what it shows of
            these:
          </p>
          {[true, false].map(elsewhere => {
            const items = asked.items.filter(
              item => item.elsewhere === elsewhere,
            );

            return (
              items.length > 0 && (
                <section key={String(elsewhere)}>
                  {elsewhere && <Group>From another or an unknown drive</Group>}
                  {!elsewhere && <Group>From this drive</Group>}
                  <WebsiteShownList items={items} />
                </section>
              )
            );
          })}
        </ConfirmationDialog>
      )}
      <Dialog {...needsHostingDialog} width='30rem'>
        {needsHostingOpen && hostingOff && (
          <WebsiteNeedsHosting reason={hostingOff} />
        )}
      </Dialog>
      <Dialog {...versionsDialog}>
        <DialogTitle>
          <h1>Website versions</h1>
        </DialogTitle>
        <DialogContent>
          <Column gap='1rem'>
            {!!deployments.length && (
              <Field label='Previous version' fieldId='hosting-release'>
                <select
                  id='hosting-release'
                  value={previous}
                  onChange={event => setPrevious(event.target.value)}
                >
                  <option value=''>Choose a version</option>
                  {deployments.toReversed().map(id => (
                    <option key={id} value={id}>
                      {id === live ? `${madeAt(id)} (online)` : madeAt(id)}
                    </option>
                  ))}
                </select>
              </Field>
            )}
            <Row gap='0.5rem' wrapItems>
              {previous && state?.versions?.[previous] && (
                <ButtonSubtle
                  as='a'
                  href={`/app/show?subject=${encodeURIComponent(project)}&view=website-version:${previous}`}
                >
                  Preview version
                </ButtonSubtle>
              )}
              <Button
                subtle
                disabled={busy || !previous || !canWrite}
                onClick={() =>
                  run(async () => {
                    if (status) await activate(previous, status);
                  })
                }
              >
                Restore version
              </Button>
            </Row>
            {!!state?.history.length && (
              <details>
                <summary>Publication history</summary>
                <ol>
                  {state.history.toReversed().map((entry, index) => (
                    <li key={index}>
                      {showTime(entry.at)}:{' '}
                      {!entry.deployment
                        ? 'Unpublished'
                        : deployments.includes(entry.deployment)
                          ? `The version of ${madeAt(entry.deployment)}`
                          : 'An older version'}
                    </li>
                  ))}
                </ol>
              </details>
            )}
          </Column>
        </DialogContent>
      </Dialog>
    </>
  );
}

const showTime = (time: number | undefined): string =>
  new Date(time ?? 0).toLocaleString(getAppLocale(), {
    dateStyle: 'medium',
    timeStyle: 'medium',
  });

const Dot = styled.span`
  width: 0.5rem;
  height: 0.5rem;
  border-radius: 50%;
  background: currentColor;
`;
const Group = styled.h2`
  margin: 1rem 0 0.25rem;
  font-size: 1rem;
`;
const Muted = styled.p`
  margin: 0;
  font-size: 0.85rem;
  color: ${p => p.theme.colors.textLight};
`;
