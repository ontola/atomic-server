import {
  core,
  useCurrentAgent,
  useArray,
  useCanWrite,
  useResource,
  useStore,
  useString,
  type Resource,
} from '@tomic/react';
import { useId, type JSX } from 'react';
import {
  FaChevronDown,
  FaChevronRight,
  FaCircleCheck,
  FaRegCircle,
  FaRocket,
} from 'react-icons/fa6';
import { ButtonClean } from '@tomic/ui/components/Button';
import { styled } from 'styled-components';
import { useSettings } from '@helpers/AppSettings';
import { useAISidebar } from '@components/AI/AISidebarContext';
import { openShareDialog } from '@components/Share/shareDialogState';
import { constructOpenURL } from '@helpers/navigation';
import { useNavigateWithTransition } from '@hooks/useNavigateWithTransition';
import { useIsPrivateDrive } from '@hooks/useIsPrivateDrive';
import {
  useOnboardingProgress,
  type OnboardingStep,
} from '@hooks/useOnboardingProgress';
import { useNewRoute } from '@helpers/useNewRoute';
import { openSaveWorkDialog } from '@components/SaveWork/saveWorkDialogState';
import {
  IconSlot,
  SideBarMenuItemLink,
  SideBarMenuRow,
  SideBarMenuRowIcon,
  SideBarMenuRowLabel,
} from './SideBarMenuItem';
import { userSettingProps, useUserSetting } from '@hooks/useUserSetting';
import { SIDEBAR_BAR_HEIGHT, SIDEBAR_BAR_HEIGHT_TOUCH } from './SidebarCSSVars';
import { Panel, usePanelList } from './usePanelList';
import { hideHoverUiHint, showUiHint, type UiHintTarget } from '@hooks/uiHint';
import { Dialog, useDialog } from '../Dialog';
import { NewMessageDialogBody } from '@views/Conversation/NewMessageDialog';
import { BUILD_APP_PROMPT } from '@components/AI/buildAppPrompt';
import { UiHint } from '../UiHint';
import { getAccountServiceUrl } from '@helpers/managed/cloudSync';
import { SectionTitle } from '@views/Drive/SectionTitle';
import { DESKTOP_DOWNLOAD_URL } from '@components/Logo';
import { openExternal } from '@helpers/openExternal';
import { paths } from '../../routes/paths';
import { useSyncStatus } from './syncStatus';

export type GettingStartedPlacement = 'sidebar' | 'page' | 'tasks';

type PanelProps = {
  placement?: GettingStartedPlacement;
  /** The shortcut requests an expanded group, even after a previous collapse. */
  reveal?: boolean;
  onCollapse?: () => void;
};

/**
 * The sidebar shortcut, My tasks group and drive page share the same steps.
 * Progress is inferred from this drive. No assignments are created.
 */
export function GettingStartedPanel(props: PanelProps): JSX.Element | null {
  const { drive } = useSettings();
  const resource = useResource(drive);
  const canEdit = useCanWrite(resource);
  const [agent] = useCurrentAgent();
  const isPrivate = useIsPrivateDrive(resource.subject);
  // Whoever made the drive is its first writer; people invited later come after.
  const [writers] = useArray(resource, core.properties.write);
  const mine = writers?.[0];

  return canEdit && !isPrivate && agent && mine === agent.subject ? (
    <Steps drive={resource} {...props} />
  ) : null;
}

/** Targets that live in the sidebar, which is a drawer on a narrow screen. */
const SIDEBAR_TARGETS: UiHintTarget[] = ['new-row'];

function Steps({
  drive,
  placement = 'sidebar',
  reveal,
  onCollapse,
}: PanelProps & {
  drive: Resource;
}): JSX.Element | null {
  const [name] = useString(drive, core.properties.name);
  const progress = useOnboardingProgress(drive.subject, name);
  // Once the basics are done the panel moves on to the advanced round.
  const advanced = progress.doneCount === progress.steps.length;
  const steps = advanced ? progress.advancedSteps : progress.steps;
  const doneCount = advanced ? progress.advancedDoneCount : progress.doneCount;
  const { enabledPanels } = usePanelList();
  const { setSideBarLocked } = useSettings();

  if (doneCount === steps.length) return null;
  const panelTitle = advanced ? 'Next steps' : 'Getting started';
  const count = (
    <Count>
      {doneCount} of {steps.length}
    </Count>
  );

  if (placement === 'sidebar') {
    if (!enabledPanels.has(Panel.GettingStarted)) return null;

    return (
      <SideBarMenuItemLink
        clean
        path={`${paths.myTasks}?gettingStarted=true`}
        data-testid='getting-started'
        title={panelTitle}
        onClickCapture={() => {
          if (sidebarCoversPage()) setSideBarLocked(false);
        }}
      >
        <ShortcutRow>
          <SideBarMenuRowIcon>
            <FaRocket aria-hidden />
          </SideBarMenuRowIcon>
          <SideBarMenuRowLabel>{panelTitle}</SideBarMenuRowLabel>
          {count}
        </ShortcutRow>
      </SideBarMenuItemLink>
    );
  }

  const rows = (
    <StepRows
      drive={drive}
      steps={steps}
      markDesktopDownloadOpened={progress.markDesktopDownloadOpened}
    />
  );

  if (placement === 'page') {
    return (
      <section aria-label={panelTitle} data-testid='getting-started-page'>
        <SectionHeading>
          <SectionTitle>{panelTitle}</SectionTitle>
          {count}
        </SectionHeading>
        <PageSteps>{rows}</PageSteps>
      </section>
    );
  }

  return (
    <TaskGroup
      title={panelTitle}
      count={count}
      reveal={reveal}
      onCollapse={onCollapse}
    >
      {rows}
    </TaskGroup>
  );
}

function TaskGroup({
  title,
  count,
  reveal,
  onCollapse,
  children,
}: Pick<PanelProps, 'reveal' | 'onCollapse'> & {
  title: string;
  count: JSX.Element;
  children: JSX.Element;
}) {
  const id = useId();
  // Keep the existing per-user fold preference when moving out of the sidebar.
  const [expanded, setExpanded] = useUserSetting<boolean>(
    userSettingProps.onboardingPanelOpen,
    'gettingStartedPanelHeight.open',
    true,
  );
  const open = reveal || expanded;

  return (
    <Group aria-label={title} data-testid='getting-started-tasks'>
      <GroupToggle
        type='button'
        aria-expanded={open}
        aria-controls={id}
        onClick={() => {
          setExpanded(!open);
          if (open && reveal) onCollapse?.();
        }}
      >
        <FaRocket aria-hidden />
        <strong>{title}</strong>
        {count}
        {open ? <FaChevronDown aria-hidden /> : <FaChevronRight aria-hidden />}
      </GroupToggle>
      <div id={id} hidden={!open}>
        {open && children}
      </div>
    </Group>
  );
}

function StepRows({
  drive,
  steps,
  markDesktopDownloadOpened,
}: {
  drive: Resource;
  steps: OnboardingStep[];
  markDesktopDownloadOpened: () => void;
}): JSX.Element {
  const { openChat, askAI } = useAISidebar();
  const [dialogProps, showMessageDialog, closeMessageDialog, messageOpen] =
    useDialog();
  const navigate = useNavigateWithTransition();
  const navigateToNewRoute = useNewRoute(drive.subject);
  const { setSideBarLocked } = useSettings();
  const store = useStore();
  // The sidebar's own condition (SideBarDrive's "Only on this device"), read
  // through the status so it follows sync turning on or off. A drive this
  // node stores is not only saved on this device, even for a guest.
  const syncStatus = useSyncStatus();
  const onlyOnThisDevice =
    !!syncStatus.drive && store.isUnhostedDrive(syncStatus.drive);

  // From a page, open the drawer only for a hint in the sidebar.
  const closeDrawer = (target: UiHintTarget) => {
    if (!sidebarCoversPage()) return;
    setSideBarLocked(SIDEBAR_TARGETS.includes(target));
  };

  const copy: Record<
    OnboardingStep['id'],
    {
      title: string;
      hint: string;
      /** The callout text on the target. */
      pointer: string;
      run: () => void;
      /** Absent when the step opens its own dialog instead of pointing. */
      target?: UiHintTarget;
    }
  > = {
    name: {
      title: 'Name your drive',
      hint: 'Give your drive a name: a team, company, class or household',
      pointer: 'Click to name your drive',
      target: 'drive-title',
      run: () => {
        // The title on screen may belong to a document: go to the drive's own
        // page, where the hint points at that page's title.
        closeDrawer('drive-title');
        navigate(constructOpenURL(drive.subject));
        showUiHint('drive-title', copy.name.pointer, {
          scope: drive.subject,
          force: true,
          nudge: true,
        });
      },
    },
    create: {
      title: 'Make something',
      hint: 'Add a document or table to this drive',
      pointer: 'Make a document or table here',
      target: 'new-row',
      run: () => {
        closeDrawer('new-row');
        pointAt('new-row', copy.create.pointer, navigateToNewRoute);
      },
    },
    ai: {
      title: 'Talk to the AI',
      hint: 'Ask it to find, write or organize things in your drive',
      pointer: 'Talk to the AI here',
      target: 'ai-button',
      run: () => {
        closeDrawer('ai-button');
        pointAt('ai-button', copy.ai.pointer, () =>
          openChat(undefined, { withoutContext: true }),
        );
      },
    },
    invite: {
      title: 'Invite someone',
      hint: 'Share this drive with a teammate or a friend',
      pointer: 'Share this drive here',
      target: 'share-button',
      run: () => {
        closeDrawer('share-button');
        navigate(constructOpenURL(drive.subject));
        pointAt('share-button', copy.invite.pointer, () =>
          openShareDialog(drive.subject),
        );
      },
    },
    save: {
      title: getAccountServiceUrl()
        ? 'Register with email'
        : 'Connect a device',
      hint: 'Register your email or connect a device to open it elsewhere',
      pointer: 'Register here',
      target: 'save-row',
      run: openSaveWorkDialog,
    },
    table: {
      title: 'Make a table',
      hint: 'Tables with your own columns, like a small database',
      pointer: 'Make a table here',
      target: 'new-row',
      run: () => {
        closeDrawer('new-row');
        pointAt('new-row', copy.table.pointer, navigateToNewRoute);
      },
    },
    form: {
      title: 'Make a form',
      hint: 'Collect answers from anyone with a link',
      pointer: 'Click New, then choose Form',
      target: 'new-row',
      run: () => {
        closeDrawer('new-row');
        pointAt('new-row', copy.form.pointer, navigateToNewRoute);
      },
    },
    app: {
      title: 'Build an app with AI',
      hint: 'Describe what you need and the AI builds it in your drive',
      pointer: 'Build an app with AI here',
      target: 'ai-button',
      run: () => {
        closeDrawer('ai-button');
        // The hint shows where the AI lives; the ask goes out either way.
        pointAt('ai-button', copy.app.pointer, () => {});
        askAI({ prompt: BUILD_APP_PROMPT });
      },
    },
    message: {
      title: 'Send someone a message',
      hint: 'Write to someone you invited, like a colleague or friend',
      pointer: 'Send a message here',
      run: showMessageDialog,
    },
    desktop: {
      title: 'Get the desktop app',
      hint: 'Open your drives from the Dock or taskbar, also offline',
      pointer: 'Get the desktop app',
      run: () => {
        markDesktopDownloadOpened();
        void openExternal(DESKTOP_DOWNLOAD_URL);
      },
    },
  };

  return (
    <>
      <Dialog {...dialogProps} width='30rem'>
        {messageOpen && <NewMessageDialogBody onDone={closeMessageDialog} />}
      </Dialog>
      {steps.map(step => {
        const { title, hint, pointer, run, target } = copy[step.id];

        // Not yet saved: the step is the guest's next move, a row with its own
        // warning, and it opens the Save dialog in place.
        // Registered, but no backup yet: the drive is still only here, so the
        // row stays and leads to the drive's backup on the Sync page.
        if (step.id === 'save' && !step.done) {
          const backup = step.needs === 'backup';

          return (
            <UiHint key={step.id} target='save-row'>
              <SaveRow
                as='button'
                type='button'
                onClick={
                  backup
                    ? () =>
                        navigate(
                          `${paths.sync}&${new URLSearchParams({ drive: drive.subject })}`,
                        )
                    : run
                }
                data-testid='guest-save-row'
                data-done={false}
              >
                <IconSlot aria-hidden>
                  <FaRegCircle />
                </IconSlot>
                <SaveText>
                  <SaveAction>
                    {backup ? 'Back up this drive' : title}
                  </SaveAction>
                  {onlyOnThisDevice && (
                    <SaveNote>Only saved on this device</SaveNote>
                  )}
                </SaveText>
              </SaveRow>
            </UiHint>
          );
        }

        const need =
          step.needs === 'ai-source'
            ? 'Needs an AI source: your own key or Ollama'
            : undefined;
        const inert = step.done;
        const tooltip = need ? `${hint}. ${need}` : hint;

        const hoverHint = () => {
          // A drawer that is out of view has nothing to point at.
          if (!target) return;

          if (sidebarCoversPage() && SIDEBAR_TARGETS.includes(target)) return;

          showUiHint(target, pointer, {
            hover: true,
            scope: step.id === 'name' ? drive.subject : undefined,
          });
        };

        return (
          <StepRow
            key={step.id}
            as='button'
            type='button'
            disabled={inert}
            aria-disabled={inert}
            title={tooltip}
            data-done={step.done}
            onClick={() => {
              run();
            }}
            onPointerEnter={e => {
              if (!inert && e.pointerType === 'mouse') hoverHint();
            }}
            onPointerLeave={hideHoverUiHint}
            onFocus={e => {
              if (!inert && e.currentTarget.matches(':focus-visible'))
                hoverHint();
            }}
            onBlur={hideHoverUiHint}
          >
            <IconSlot aria-hidden>
              {step.done ? <FaCircleCheck /> : <FaRegCircle />}
            </IconSlot>
            <SideBarMenuRowLabel>{title}</SideBarMenuRowLabel>
          </StepRow>
        );
      })}
    </>
  );
}

/**
 * Points at where the step is done, so people learn where things live. Falls
 * back to doing the step when that place is not on screen (a top bar item in
 * a More menu, say), waiting a moment for the page just navigated to.
 */
function pointAt(
  target: UiHintTarget,
  text: string,
  fallback: () => void,
): void {
  const deadline = Date.now() + 3000;

  const attempt = () => {
    if (showUiHint(target, text, { nudge: true })) return;
    if (Date.now() < deadline) setTimeout(attempt, 100);
    else fallback();
  };

  attempt();
}

/** Below the width where the sidebar is a drawer over the page (see SideBar). */
const sidebarCoversPage = () => window.matchMedia('(max-width: 599px)').matches;

const ShortcutRow = styled(SideBarMenuRow)`
  min-height: ${SIDEBAR_BAR_HEIGHT};
  padding-inline: 0.125rem;
  font-size: 0.875rem;
  font-weight: 600;
  gap: 0.25rem;

  ${IconSlot} {
    width: 1rem;
    margin: 0;
  }
  small {
    padding: 0;
    font-weight: 500;
    font-variant-numeric: tabular-nums;
  }

  @media (pointer: coarse) {
    min-height: ${SIDEBAR_BAR_HEIGHT_TOUCH};
  }
`;

const Group = styled.section`
  border: 1px solid ${p => p.theme.colors.bg2};
  border-radius: ${p => p.theme.radius};
  padding: 0.125rem 0.5rem;

  button {
    min-height: 2.25rem;
    color: ${p => p.theme.colors.text};
    @media (pointer: coarse) {
      min-height: 2.75rem;
    }
  }
  button[data-done='true'] {
    color: ${p => p.theme.colors.textLight};
    text-decoration: line-through;
  }
`;

const GroupToggle = styled(ButtonClean)`
  display: flex;
  width: 100%;
  align-items: center;
  text-align: start;
  padding: 0.5rem;
  gap: 0.625rem;
  border-radius: ${p => p.theme.radius};
  strong {
    flex: 1;
    overflow-wrap: anywhere;
  }
  svg {
    font-size: 0.8rem;
    color: ${p => p.theme.colors.main};
  }
  &:hover {
    background: ${p => p.theme.colors.bg1};
  }
`;

/** A sidebar menu row that is a button: same box, font and hover as the rest. */
const StepRow = styled(SideBarMenuRow)`
  border: 0;
  font: inherit;
  cursor: pointer;

  &:disabled {
    color: ${p => p.theme.colors.textLight};
    cursor: default;
    opacity: 0.6;
    background-color: transparent;
  }
`;

const SaveRow = styled(StepRow)`
  padding-inline-end: 0.5rem;
  padding-block: 0.25rem;

  &:focus-visible {
    outline: 2px solid ${p => p.theme.colors.main};
    outline-offset: -2px;
  }
`;

const SaveText = styled.span`
  display: flex;
  flex: 1;
  flex-direction: column;
  min-width: 0;
  text-align: start;
  line-height: 1.25;
`;

const SaveAction = styled(SideBarMenuRowLabel)`
  flex: none;
  color: ${p => p.theme.colors.main};
`;

const SaveNote = styled(SideBarMenuRowLabel)`
  flex: none;
  font-size: 0.75rem;
  color: ${p => p.theme.colors.textLight};
`;

const Count = styled.small`
  white-space: nowrap;
  padding-right: 0.5rem;
  color: ${p => p.theme.colors.textLight};
`;

const SectionHeading = styled.div`
  display: flex;
  align-items: baseline;
  justify-content: space-between;
  gap: 1rem;
  margin-bottom: 0.75rem;

  h2 {
    margin: 0;
  }
`;

const PageSteps = styled.div`
  display: flex;
  flex-direction: column;
  gap: 0.125rem;
  max-width: 28rem;
`;
