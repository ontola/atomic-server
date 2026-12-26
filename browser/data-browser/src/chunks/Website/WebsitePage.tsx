import { useCallback, useMemo, useState } from 'react';
import styled from 'styled-components';
import { useCanWrite, useStore, type Resource } from '@tomic/react';
import { FaCheck, FaPencil } from 'react-icons/fa6';
import { Button } from '@tomic/ui/components/Button';
import { useCustomContextItems } from '@components/ResourceContextMenu';
import { PageActionButton, PageActions } from '@components/PageActions';
import { Spinner } from '@components/Spinner';
import { useAISidebar, newContextItem } from '@components/AI/AISidebarContext';
import type { AIAtomicResourceMessageContext } from '@chunks/AI/types';
import { AskToFinish, BuildingScreen } from '../AppPage/BuildingScreen';
import { useBuildState } from '../AppPage/useAppBuilding';
import { downloadWebsite } from './websiteExport';
import { setWebsiteBuilding } from './websiteModel';
import { useWebsiteDraft } from './useWebsiteDraft';
import { WebsiteEditor } from './WebsiteEditor';
import { WebsiteFrame } from './WebsiteFrame';
import { WebsiteHosting } from './WebsiteHosting';
import { WebsiteNotice } from './WebsiteNotice';

const FINISH =
  /* @wc-ignore */ 'This website is not finished. Read what is there with describe_website, then finish it with update_website.';

export function WebsitePage({ resource }: { resource: Resource }) {
  const store = useStore();
  const canWrite = useCanWrite(resource);
  const { askAI } = useAISidebar();
  const [pagePath, setPagePath] = useState('/');
  const [edit, setEdit] = useState(false);
  const [typing, setTyping] = useState(false);
  const [saving, setSaving] = useState(false);
  const [downloading, setDownloading] = useState(false);
  const [hostingProblem, setHostingProblem] = useState('');
  const { config, draft, editable, failure, stale, retry } = useWebsiteDraft(
    resource,
    { paused: typing, edit },
  );
  const building = useBuildState(config?.buildingSince);
  const isWritten = !!config && Object.keys(config.files).length > 0;
  const errors = (draft?.problems ?? [])
    .filter(({ level }) => level === 'error')
    .map(({ file, message }) => (file ? `${file}: ${message}` : message));
  const isBroken = !!failure || errors.length > 0;

  const ask = useCallback(
    (prompt: string) =>
      askAI({
        prompt,
        context: [
          newContextItem<AIAtomicResourceMessageContext>({
            type: 'atomic-resource',
            subject: resource.subject,
          }),
        ],
      }),
    [askAI, resource.subject],
  );

  const menuItems = useMemo(
    () => [
      {
        id: 'website-design',
        label: 'Design with AI',
        disabled: !canWrite,
        onClick: () =>
          ask(
            /* @wc-ignore */ 'Help me design this website. Read it with describe_website, ask what I want to change, then use update_website.',
          ),
      },
      {
        id: 'website-download',
        label: 'Download website',
        disabled: !draft || stale || downloading || isBroken,
        onClick: () => {
          if (!draft) return;
          setDownloading(true);
          downloadWebsite(draft, store)
            .catch(error => store.notifyError(error))
            .finally(() => setDownloading(false));
        },
      },
    ],
    [ask, draft, canWrite, stale, downloading, isBroken, store],
  );
  useCustomContextItems(menuItems);

  if (config && !isWritten)
    return (
      <BuildingScreen
        resource={resource}
        stopped={building !== 'building'}
        finishPrompt={FINISH}
      >
        {building === 'building'
          ? 'This website is being built. It appears here as soon as there is something to see.'
          : 'Building this website seems to have stopped before it was done.'}
      </BuildingScreen>
    );

  return (
    <Page>
      <PageActions>
        {building === 'building' && (
          <Building role='status'>
            <Spinner size='1em' /> <span>Being built</span>
          </Building>
        )}
        {canWrite && (
          <PageActionButton
            subtle
            title={edit ? undefined : 'Change the text on the page'}
            aria-pressed={edit}
            disabled={!draft}
            onClick={() => setEdit(!edit)}
          >
            {edit ? <FaCheck aria-hidden /> : <FaPencil aria-hidden />}
            <span>{edit ? 'Done' : 'Edit'}</span>
          </PageActionButton>
        )}
        <WebsiteHosting
          key={resource.subject}
          resource={resource}
          draft={draft}
          refreshing={stale || typing || saving || building === 'building'}
          isBroken={isBroken}
          canWrite={canWrite}
          onProblem={setHostingProblem}
        />
      </PageActions>
      {failure ? (
        <WebsiteNotice
          alert
          details={[failure]}
          actions={
            <Button subtle onClick={retry}>
              Try again
            </Button>
          }
        >
          This website cannot be shown now.
        </WebsiteNotice>
      ) : building === 'stopped' ? (
        <WebsiteNotice
          details={errors}
          actions={
            canWrite && (
              <>
                <AskToFinish subject={resource.subject} prompt={FINISH} />
                <Button
                  subtle
                  onClick={() =>
                    void setWebsiteBuilding(
                      store,
                      store.getDrive()!,
                      resource.subject,
                      undefined,
                    ).catch(error => store.notifyError(error))
                  }
                >
                  Dismiss
                </Button>
              </>
            )
          }
        >
          Building this website seems to have stopped before it was done.
        </WebsiteNotice>
      ) : (
        building === 'ready' &&
        errors.length > 0 && (
          <WebsiteNotice
            alert
            details={errors}
            actions={
              canWrite && (
                <Button
                  onClick={() =>
                    ask(
                      /* @wc-ignore */ [
                        'Something is wrong with this website. Read it with describe_website, work out what went wrong, and fix it with update_website.',
                        '',
                        ...errors,
                      ].join('\n'),
                    )
                  }
                >
                  Fix with AI
                </Button>
              )
            }
          >
            Something on this website does not work yet, so it cannot go online.
          </WebsiteNotice>
        )
      )}
      {hostingProblem && (
        <WebsiteNotice alert details={[hostingProblem]}>
          Whether this website is online could not be checked.
        </WebsiteNotice>
      )}
      {draft ? (
        <WebsiteFrame
          artifact={(edit && editable) || draft}
          edit={edit && !!editable}
          hold={typing || saving}
          stale={stale}
          pagePath={pagePath}
          onNavigate={setPagePath}
        >
          {view => (
            <WebsiteEditor
              view={view}
              website={resource}
              active={edit}
              onEditing={setTyping}
              onSaving={setSaving}
            />
          )}
        </WebsiteFrame>
      ) : (
        !failure && <Spinner centered />
      )}
    </Page>
  );
}

const Page = styled.div`
  display: flex;
  flex-direction: column;
  height: 100%;
  min-height: 0;
`;
const Building = styled.span`
  display: inline-flex;
  align-items: center;
  gap: 0.5rem;
  font-size: 0.875rem;
  white-space: nowrap;
`;
