import {
  canonicalizeScheme,
  core,
  StoreEvents,
  useArray,
  useCanWrite,
  useCurrentAgent,
  useResource,
  useStore,
  useString,
  type Resource,
} from '@tomic/react';
import { useEffect, useEffectEvent, useState } from 'react';
import { LuListChecks } from 'react-icons/lu';
import { Button } from '@tomic/ui/components/Button';
import { useSettings } from '@helpers/AppSettings';
import { useAISettings } from '@components/AI/AISettingsContext';
import { useIsPrivateDrive } from '@hooks/useIsPrivateDrive';
import { useLocalStorage } from '@hooks/useLocalStorage';
import {
  onboardingKeys,
  useEditedWelcomeDocument,
  useOnboardingProgress,
} from '@hooks/useOnboardingProgress';
import { useUserSetting, userSettingProps } from '@hooks/useUserSetting';
import { getAccountServiceUrl } from '@helpers/managed/cloudSync';
import { newWelcomeDrive } from '@helpers/startWelcomeDrive';
import { showAppAI } from '../../embed/settings';
import { installTarget } from '@helpers/tasks/installation';
import {
  findOnboardingBoard,
  installOnboardingBoard,
  ONBOARDING_BOARD_ID,
  syncOnboardingBoard,
  type OnboardingBoard,
  type OnboardingTask,
  type WelcomeTable,
} from '@helpers/tasks/onboardingBoard';

/** Stored in the current language, just like the Welcome document. */
export function practiceTasks(
  workspace: boolean,
  ai: boolean,
): OnboardingTask[] {
  const tasks: OnboardingTask[] = [
    {
      id: 'profile',
      title: 'Set your name',
      description: 'Enter the name others will see and press Enter.',
    },
  ];

  if (workspace)
    tasks.push(
      {
        id: 'name',
        title: 'Name your drive',
        description: 'Type a new name for this drive and press Enter.',
      },
      {
        id: 'edit',
        title: 'Edit the document',
        description: 'Type a sentence or select some text and make it bold.',
      },
    );

  // Before inviting: an email invitation needs an account.
  if (workspace && getAccountServiceUrl())
    tasks.push({
      id: 'save',
      title: 'Register with email',
      description:
        'Register to keep a backup of your work and open it on your other devices.',
    });

  if (workspace)
    tasks.push({
      id: 'invite',
      title: 'Invite someone',
      description:
        'Send an invitation or copy an invite link to work on this drive together. Working alone? Check off this task to skip it.',
    });

  tasks.push(
    {
      id: 'table',
      title: 'Make a table',
      description:
        'Pick a template or start with an empty table and add your own columns.',
    },
    {
      id: 'form',
      title: 'Make a form',
      description: 'Add a question and preview the form before you share it.',
    },
    {
      id: 'message',
      title: 'Send a message',
      description:
        'Pick someone who joined your drive and send them a message. Nobody here yet? Invite someone first.',
    },
  );

  if (ai)
    tasks.push(
      {
        id: 'ai',
        title: 'Talk to the AI',
        description: 'Ask it to suggest a checklist for your next project.',
      },
      {
        id: 'app',
        title: 'Build an app with AI',
        description:
          'Describe the app you want in a new AI chat. Try asking for a dashboard for one of your tables.',
      },
    );

  tasks.push({
    id: 'connect',
    title: 'Connect an app',
    description:
      'Install an app from the catalog, or connect a service you already use. In New, search for one by name.',
  });

  tasks.push(
    installTarget() === 'mobile'
      ? {
          id: 'mobile',
          title: 'Add Atomic to your home screen',
          description:
            'Choose Add to Home Screen from the Share menu of your browser, or Install app from its menu. Then open Atomic from the new icon.',
        }
      : {
          id: 'desktop',
          title: 'Install the desktop app',
          description:
            'Download Atomic on your computer, open the app and sign in with the same account.',
        },
    {
      id: 'timer',
      title: 'Track time on this task',
      description:
        'Press Play on this task, then Pause to finish it. Only you can see the time you logged, under This week in My tasks.',
    },
    {
      id: 'finish',
      title: 'Check off this task',
      description:
        'Click the circle to the left of the title. You find the task again under Done in My tasks.',
    },
  );

  return tasks;
}

/** No onboarding UI here. Only a just-created Welcome drive may request an
 * automatic install. Returning users can opt in from their own My tasks. */
export function OnboardingTasks() {
  const { drive } = useSettings();
  const [agent] = useCurrentAgent();
  const store = useStore();
  const resource = useResource(drive);
  const [writers] = useArray(resource, core.properties.write);
  const [readers] = useArray(resource, core.properties.read);
  const canEdit = useCanWrite(resource);
  const home = useIsPrivateDrive(drive);
  const [welcome] = useUserSetting<string | undefined>(
    userSettingProps.welcomeDrive,
    onboardingKeys.welcomeDrive(agent?.subject),
    undefined,
  );
  const [hidden] = useLocalStorage<string[]>(
    'atomic.sidebar-hidden-panels',
    [],
  );
  const fresh = newWelcomeDrive.get(store);
  const welcomeTable = fresh?.drive === drive ? fresh : undefined;

  if (!agent?.subject || !canEdit || !drive) return null;
  const me = canonicalizeScheme(agent.subject);
  if ([...writers, ...readers].some(who => canonicalizeScheme(who) !== me))
    return null;
  if (
    !home &&
    (writers?.[0] !== agent.subject ||
      (!welcomeTable &&
        (!welcome ||
          canonicalizeScheme(welcome) !== canonicalizeScheme(drive))))
  )
    return null;

  return (
    <WatchBoard
      key={agent.subject + drive}
      drive={resource}
      me={agent.subject}
      home={home}
      seedTable={
        !home && !hidden.includes('gettingstarted') && !hidden.includes('tasks')
          ? welcomeTable
          : undefined
      }
    />
  );
}

function WatchBoard({
  drive,
  me,
  home,
  seedTable,
}: {
  drive: Resource;
  me: string;
  home: boolean;
  seedTable?: WelcomeTable;
}) {
  const store = useStore();
  const { enableAI, needsAccountForAI } = useAISettings();
  // A guest gets the AI tasks too: they start with registering.
  const offerAI = showAppAI(enableAI) || needsAccountForAI;
  const [board, setBoard] = useState<OnboardingBoard>();
  const edited = useEditedWelcomeDocument(
    seedTable?.document,
    board?.rows.edit,
  );
  const [, setOpen] = useLocalStorage('tasksPanelHeight.open', false);

  useEffect(() => {
    let cancelled = false;

    const load = async (table?: WelcomeTable) => {
      const current = table
        ? await installOnboardingBoard(
            store,
            me,
            'Getting started',
            practiceTasks(true, offerAI),
            table,
          )
        : await findOnboardingBoard(store, me);
      if (cancelled) return;

      if (table) {
        newWelcomeDrive.delete(store);
        setOpen(true);
      }

      setBoard(current);
    };

    void load(seedTable).catch(error => {
      // On an existing account no onboarding is expected, and a private
      // drive that became shared must never participate.
      if (seedTable && !cancelled)
        console.warn('Could not add practice tasks', error);
    });
    const off = store.on(StoreEvents.ResourceManuallyCreated, resource => {
      if (resource.get(core.properties.localId) === ONBOARDING_BOARD_ID)
        void load().catch(error =>
          console.warn('Could not load practice tasks', error),
        );
    });

    return () => {
      cancelled = true;
      off();
    };
  }, [store, me, seedTable, drive.subject, offerAI, setOpen]);

  // A private drive already has the practice table. Its contents cannot
  // count as progress on a task about the separate Welcome drive.
  if (!board || home === !!board.rows.name) return null;

  return <Progress board={board} drive={drive} me={me} edited={edited} />;
}

function Progress({
  board,
  drive,
  me,
  edited,
}: {
  board: OnboardingBoard;
  drive: Resource;
  me: string;
  edited: boolean;
}) {
  const store = useStore();
  const [name] = useString(drive, core.properties.name);
  const { steps, advancedSteps } = useOnboardingProgress(
    drive.subject,
    name,
    board.table,
    edited,
    !!board.rows.connect,
  );
  const completed = [...steps, ...advancedSteps].filter(
    step => step.done && board.rows[step.id],
  );
  const changes = completed.map(step => step.id).join(' ');
  const sync = useEffectEvent(() =>
    syncOnboardingBoard(store, me, board, completed).catch(error =>
      console.warn('Could not update practice tasks', error),
    ),
  );

  useEffect(() => {
    if (changes) void sync();
  }, [changes, board]);

  return null;
}

export function StartOnboardingButton() {
  const { drive } = useSettings();
  const [agent] = useCurrentAgent();
  const home = useIsPrivateDrive(drive);
  if (!home || !agent?.subject) return null;

  return <StartButton key={agent.subject} me={agent.subject} />;
}

function StartButton({ me }: { me: string }) {
  const store = useStore();
  const { enableAI, needsAccountForAI } = useAISettings();
  const [available, setAvailable] = useState(false);
  const [pending, setPending] = useState(false);

  useEffect(() => {
    let cancelled = false;
    void findOnboardingBoard(store, me)
      .then(board => {
        if (!cancelled && !board) setAvailable(true);
      })
      .catch(() => {
        // No offer while we cannot verify that this is a private, writable drive.
      });

    return () => {
      cancelled = true;
    };
  }, [store, me]);

  if (!available) return null;

  const start = async () => {
    setPending(true);

    try {
      const board = await installOnboardingBoard(
        store,
        me,
        'Getting started',
        practiceTasks(false, showAppAI(enableAI) || needsAccountForAI),
      );
      setAvailable(false);
      await store.notifyResourceManuallyCreated(
        await store.getResource(board.table),
      );
    } catch (error) {
      store.notifyError(error as Error);
    }

    setPending(false);
  };

  return (
    <Button
      ghost
      onClick={start}
      disabled={pending}
      loading={pending ? 'Adding tasks…' : undefined}
    >
      <LuListChecks aria-hidden />
      Add practice tasks
    </Button>
  );
}
