import {
  canPurchaseHostedAICredits,
  HOSTED_AI_USAGE_EVENT,
} from '@helpers/managed/ai';
import { getManagedApiBase, getManagedDeviceToken } from '@helpers/managed/api';
import { isRunningInTauri } from '@helpers/tauri';
import { getAccountServiceUrl } from '@helpers/managed/cloudSync';
import { openSaveWorkDialog } from '@components/SaveWork/saveWorkDialogState';
import { isHostedDistribution } from '@helpers/managedServer';
import { HostedAICredits } from './HostedAICredits';
import { compactionTokens } from './usageMetadata';
import { isTextLikeFile } from './toolHistory';
import { useNavigateWithTransition } from '@hooks/useNavigateWithTransition';
import { useRouter } from '@tanstack/react-router';
import { constructOpenURL } from '@helpers/navigation';
import { useSettings } from '@helpers/AppSettings';
import { useMediaQuery } from '@tomic/resource-ui/hooks/useMediaQuery';
import { useAISidebar } from '@components/AI/AISidebarContext';
import { Checkbox } from '@tomic/ui/components/forms/Checkbox';
import { paths } from '../../routes/paths';
import React, { useEffect, useMemo, useRef, useState } from 'react';
import { Column, Row } from '@tomic/ui/components/Row';
import { useAtomicMCPTools } from './useAtomicTools';
import { skillTools, getSkillsSystemPromptPart } from './skills/skill';
import { AIChatMessage } from './AIChatMessage';
import { type FileUIPart } from 'ai';
import { useTools } from './useTools';
import {
  attachRun,
  createRun,
  detachRun,
  getRun,
  type ChatRunHandlers,
} from './chatRunRegistry';
import { ChatWork, FOLLOW_KEY, type FollowHost } from './chatWork';
import { styled, keyframes } from 'styled-components';
import { GeneratingIndicator } from './GeneratingIndicator';
import { IconButton } from '@tomic/ui/components/IconButton/IconButton';
import { Button } from '@tomic/ui/components/Button';
import { ButtonLink } from '@tomic/resource-ui/components/ButtonLink';
import { FaXmark, FaPaperclip, FaFile, FaSliders } from 'react-icons/fa6';
import { useChatFind } from '@components/ChatFind';
import { savedMessageId } from './chatConversionUtils';
import { ChatMessagesContainer } from '@components/ChatMessagesContainer';
import { useStore } from '@tomic/react';
import { AIProvider } from '@components/AI/aiContstants';
import {
  AIAgent,
  type AIAtomicResourceMessageContext,
  type AIMCPResourceMessageContext,
  type AIMessageContext,
  type AIModelIdentifier,
  type AISkillMessageContext,
  type AtomicUIMessage,
} from './types';
import { useAIAgentConfig } from './AgentConfig';
import { useLiveChatEntries } from './useLiveChatEntries';
import type { AiMessageRef } from './chatConversionUtils';
import { BasicSelect } from '@tomic/ui/components/forms/BasicSelect';
import { MicrophoneSelect } from '@components/AI/MicrophoneSelect';
import { MessageContextItem } from './MessageContextItem';

import { ComboBox } from '@components/ComboBox';
import { effectFetch } from '@helpers/effectFetch';
import {
  ollamaModels as parseOllamaModels,
  ollamaTagsUrl,
  type OllamaModel,
} from '@components/AI/ollamaTags';
import { useProcessMessages } from './useProcessMessages';
import { AISetupPanel } from './AISetupPanel';
import { useOpenRouterModels } from './useOpenRouterModels';
import {
  getAutoCompactTokenThreshold,
  useModelContextLength,
} from './useModelContextLength';
import type { MentionItem } from '@chunks/RTE/AIChatInput/types';
import { useChat } from '@ai-sdk/react';
import { useClientOnlyTransport } from './ClientOnlyTransport';
import { withCodeMode } from './codeMode';
import { useConversationSummary } from './useConversationSummary';
import { Popover } from '@tomic/ui/components/Popover';
import { Trigger as PopoverTrigger } from '@radix-ui/react-popover';
import { useAISettings } from '@components/AI/AISettingsContext';
import UsesMCPServers from '@components/AI/MCP/UsesMCPServers';
import { useRAG } from './useRAG';
import { useOnValueChange } from '@tomic/ui/helpers/useOnValueChange';
import { transition } from '@tomic/ui/helpers/transition';
import { useAIChanges } from '@tomic/resource-ui/components/AIChangesContext';
import { useVectorIndexStatus } from '@hooks/useVectorIndexStatus';
import { useLocalStorage } from '@tomic/resource-ui/hooks/useLocalStorage';
import { Spinner } from '@components/Spinner';
import { LiveConversation } from './LiveConversation';
import { reportUserFacingFailure } from '../../helpers/sentry';

const AIChatInput = React.lazy(
  () => import('@chunks/RTE/AIChatInput/AsyncAIChatInput'),
);

interface RealAIChatProps {
  /** Replaces `children` and receives the in-chat find of the full page. */
  renderHeader?: (find: ReturnType<typeof useChatFind>) => React.ReactNode;
  fullView?: boolean;
  readonly?: boolean;
  initialMessages?: AtomicUIMessage[];
  /** Messages that predate the latest compaction — shown in UI but not sent to the LLM. */
  historicalMessages?: AtomicUIMessage[];
  /**
   * Sent as the first user message as soon as the chat mounts, once, when
   * there are no existing messages — e.g. the search overlay's "Start AI
   * Chat with ..." action wants its query sent as a message, not just used
   * as the chat's title.
   */
  autoSubmitMessage?: string;
  onNewMessage: (message: AtomicUIMessage) => void | Promise<void>;
  /** Called before another chat, or this one again (`next`), takes its place. */
  prepareToLeave?: {
    current: ((next?: string) => Promise<void>) | undefined;
  };
  /**
   * Called after compaction. All prior messages move to historical UI state;
   * only the summary is kept for LLM context.
   */
  onCompacted?: (
    priorMessages: AtomicUIMessage[],
    summaryMessage: AtomicUIMessage,
  ) => void;
  /** Called when a summary message is deleted and prior messages are restored. */
  onSummaryDeleted?: (restoredMessages: AtomicUIMessage[]) => void;
  externalContextItems: AIMessageContext[];
  chatSubject?: string;
  /** Messages that arrived from elsewhere (another device) and were added. */
  onSyncedMessages?: (added: Map<AtomicUIMessage, AiMessageRef>) => void;
  setExternalContextItems: React.Dispatch<
    React.SetStateAction<AIMessageContext[]>
  >;
  onDeleteMessage: (message: AtomicUIMessage) => void;
  onRegenerateMessage: (message: AtomicUIMessage) => void | Promise<void>;
}

export const RealAIChat: React.FC<React.PropsWithChildren<RealAIChatProps>> = ({
  children,
  ...props
}) => {
  return (
    <UsesMCPServers>
      <RealAIChatInner {...props}>{children}</RealAIChatInner>
    </UsesMCPServers>
  );
};

const RealAIChatInner: React.FC<React.PropsWithChildren<RealAIChatProps>> = ({
  fullView = false,
  renderHeader,
  readonly = false,
  initialMessages,
  historicalMessages,
  autoSubmitMessage,
  externalContextItems,
  chatSubject,
  onSyncedMessages,
  setExternalContextItems,
  onNewMessage,
  prepareToLeave,
  onCompacted,
  onSummaryDeleted,
  onDeleteMessage,
  onRegenerateMessage,
  children,
}) => {
  const store = useStore();
  const navigate = useNavigateWithTransition();
  const [liveActive, setLiveActive] = useState(false);
  const {
    openRouterApiKey,
    showTokenUsage,
    ollamaUrl,
    ollamaEndpoint,
    isProviderAvailable,
    hostedAI,
    enableIncludedAI,
  } = useAISettings();

  // useChat callbacks need refs to read the latest values.
  const autoCompactTokenThresholdRef = useRef<number | null>(null);
  // Use a ref for the guard so the stale onFinish closure sees the current value.
  const isCompactingRef = useRef(false);

  const {
    agents,
    saveAgents,
    getInitialAgent,
    setLastUsedAgentForChat,
    setLastUsedSidebarAgent,
  } = useAIAgentConfig();
  const getToolsForAgent = useTools();
  const {
    checkORModelSupportsImageInput,
    checkORModelSupport,
    getOutputModalities,
    models: openRouterModels,
  } = useOpenRouterModels();

  const [ollamaModels, setOllamaModels] = useState<OllamaModel[]>([]);

  useEffect(() => {
    if (!ollamaEndpoint) {
      setOllamaModels([]);

      return;
    }

    return effectFetch(ollamaTagsUrl(ollamaEndpoint))(
      data => {
        setOllamaModels(parseOllamaModels(data) ?? []);
      },
      e => {
        console.error('Failed to fetch Ollama models:', e);
        setOllamaModels([]);
      },
    );
  }, [ollamaEndpoint]);

  const currencyFormatter = useRef(
    new Intl.NumberFormat('en-US', {
      style: 'currency',
      currency: 'USD',
      minimumFractionDigits: 2,
    }),
  ).current;

  // Most recently selected model values (`provider:id`), most-recent-first.
  const [recentModelValues, setRecentModelValues] = useLocalStorage<string[]>(
    'atomic.ai.recentModels',
    [],
  );

  const combinedModelOptions = useMemo(() => {
    const openRouterOptions = openRouterModels.map(model => {
      const promptPrice =
        model.pricing?.prompt !== undefined
          ? `${currencyFormatter.format(model.pricing.prompt * 1000000)}/M input`
          : '';
      const completionPrice =
        model.pricing?.completion !== undefined
          ? `${currencyFormatter.format(model.pricing.completion * 1000000)}/M output`
          : '';
      const pricingStr = [promptPrice, completionPrice]
        .filter(Boolean)
        .join(' • ');

      return {
        label: model.name,
        // Include the provider so searching "openrouter" surfaces all of them.
        searchLabel: `${model.name.toLowerCase()} openrouter`,
        // Show the provider in the subtitle alongside the cost.
        description: ['OpenRouter', pricingStr].filter(Boolean).join(' • '),
        value: `openrouter:${model.id}`,
      };
    });

    const ollamaOptions = ollamaModels.map(model => {
      const details = [
        'Ollama (local)',
        model.details?.parameter_size
          ? `Size: ${model.details.parameter_size}`
          : '',
        model.details?.format ? `Format: ${model.details.format}` : '',
      ]
        .filter(Boolean)
        .join(' • ');

      return {
        label: model.name,
        // Include the provider so searching "ollama" surfaces all of them.
        searchLabel: `${model.name.toLowerCase()} ollama`,
        description: details,
        value: `ollama:${model.model}`,
      };
    });

    const hostedOptions = hostedAI?.enabled
      ? [
          {
            label: 'Included AI',
            searchLabel: 'included hosted atomic ai',
            description: 'Uses your account credits',
            value: `hosted:${hostedAI.model}`,
          },
        ]
      : [];
    const all = [...hostedOptions, ...openRouterOptions, ...ollamaOptions];

    // Surface recently used models at the top. With an empty query the ComboBox
    // shows the options in this order; once the user types, QuickScore re-ranks.
    const recentRank = new Map(recentModelValues.map((value, i) => [value, i]));
    const recent = all
      .filter(option => recentRank.has(option.value))
      .sort(
        (a, b) =>
          (recentRank.get(a.value) ?? 0) - (recentRank.get(b.value) ?? 0),
      );
    const rest = all.filter(option => !recentRank.has(option.value));

    return [...recent, ...rest];
  }, [
    openRouterModels,
    ollamaModels,
    currencyFormatter,
    recentModelValues,
    hostedAI,
  ]);

  const modelSelectContainerRef = useRef<HTMLDivElement>(null);

  const getRAGData = useRAG();
  const [isRagging, setIsRagging] = useState(false);
  const fileInputRef = useRef<HTMLInputElement>(null);

  const [userInput, setUserInput] = useState('');
  const [handoffDraft, setHandoffDraft] = useState<string>();
  const [attachedFiles, setAttachedFiles] = useState<File[]>([]);
  const [draggingFiles, setDraggingFiles] = useState(false);
  const fileDragDepth = useRef(0);
  const {
    defaultChatModel,
    setDefaultChatModel,
    voiceEnabled,
    transcriptionModel,
    microphoneId,
    openRouterZdr,
  } = useAISettings();
  const [selectedAgent, setSelectedAgent] = useState<AIAgent>(
    getInitialAgent(!chatSubject, chatSubject),
  );
  const [selectedModel, setActiveModel] = useState<AIModelIdentifier>(() => {
    return selectedAgent.model ?? defaultChatModel;
  });
  // Old saved agents can name a BYOK model even though this SaaS account never
  // configured a provider. They should work with the included default too.
  const activeModel =
    hostedAI?.enabled && !openRouterApiKey && !ollamaUrl
      ? defaultChatModel
      : selectedModel;
  const modelContextLength = useModelContextLength(activeModel);
  const vectorIndexing = useVectorIndexStatus();
  const searchDependentIndexing =
    vectorIndexing &&
    (selectedAgent.canReadAtomicData || selectedAgent.ragEnabled);
  const addContextToMessages = useProcessMessages({
    includeDriveInstructions: selectedAgent.canReadAtomicData,
    includeIndexingWarning: searchDependentIndexing,
  });

  const { reportAIEdit } = useAIChanges();
  // Whether the active model's provider can actually be reached. We NEVER use
  // this to block typing (a user must always be able to compose a message, even
  // while a provider is unreachable or still being set up) — only to disable the
  // SEND and to surface a clear reason.
  const canUseInput =
    isProviderAvailable(activeModel.provider) &&
    (activeModel.provider !== AIProvider.Hosted ||
      Boolean(hostedAI?.remaining_micros));

  // Why the last request failed, if it did. A request that dies — an unreachable
  // provider, a rejected key, a model that doesn't exist — used to leave no
  // trace at all: `useChat` had no `onError`, so the only evidence was a line in
  // the browser console. "I asked for something and nothing happened" is the
  // worst possible failure mode for a chat.
  const lastRequestErrorRef = useRef<string | undefined>(undefined);
  const [requestError, setRequestError] = useState<string | undefined>(
    undefined,
  );
  // What the failed reply held, in words for a bug report: how many steps ran
  // and which tools, since "nothing" alone gives nobody a place to start.
  const [requestDetail, setRequestDetail] = useState<string | undefined>(
    undefined,
  );

  /** Names the thing that didn't answer, since "no answer" alone helps nobody. */
  const providerLabel =
    activeModel.provider === AIProvider.Hosted
      ? 'Included AI'
      : activeModel.provider === AIProvider.Ollama
        ? `Ollama${ollamaUrl ? ` at ${ollamaUrl}` : ''}`
        : activeModel.provider === AIProvider.OpenRouter
          ? 'OpenRouter'
          : 'the model provider';

  // A hosted build includes AI. Telling its users to find an OpenRouter key
  // would be wrong while the account status is merely still loading or failed.
  const hostedBuild = isHostedDistribution();

  // Without an account there is no included AI; say where to get it when the
  // build offers an account service.
  const accountServiceHost = (() => {
    // A hosted web build signs people in before it gets here; the desktop
    // app is hosted too but starts without an account.
    if (
      hostedAI ||
      (hostedBuild && !isRunningInTauri()) ||
      getManagedDeviceToken()
    )
      return undefined;

    try {
      return new URL(getAccountServiceUrl() ?? '').host;
    } catch {
      return undefined;
    }
  })();

  const providerNotice = canUseInput
    ? null
    : activeModel.provider === AIProvider.Hosted
      ? 'Included AI is unavailable or your credits have run out. Check your account allowance or use your own provider. There are no automatic extra charges.'
      : activeModel.provider === AIProvider.Ollama
        ? `Can't reach Ollama${ollamaUrl ? ` at ${ollamaUrl}` : ''}. Make sure it's running, or switch to a cloud model — you can keep typing in the meantime.`
        : activeModel.provider === AIProvider.OpenRouter && accountServiceHost
          ? `Sign in to ${accountServiceHost} to use the included AI, or set up a model of your own. You can keep typing in the meantime.`
          : activeModel.provider === AIProvider.OpenRouter && hostedBuild
            ? "Included AI isn't reachable right now. Check your connection and sign-in, then reload to try again."
            : activeModel.provider === AIProvider.OpenRouter
              ? 'The AI needs a model before it can answer. Set one up first; you can keep typing in the meantime.'
              : 'No AI model provider is available. Set one up to send — you can keep typing in the meantime.';

  const creditPurchaseUrl =
    canPurchaseHostedAICredits(hostedAI) &&
    activeModel.provider === AIProvider.Hosted
      ? `${new URL(getManagedApiBase(), window.location.origin).origin}/dashboard`
      : undefined;

  const [userSelectedContextItems, setUserSelectedContextItems] = useState<
    AIMessageContext[]
  >([]);
  const { generateConversationSummary } = useConversationSummary(activeModel);
  const [controlsOpen, setControlsOpen] = useState(false);
  const focusModelOnOpen = useRef(false);
  const focusInputOnClose = useRef(false);

  const openAISettings = () => {
    setControlsOpen(false);

    return navigate('/app/settings?q=ai');
  };

  // Bumped to move focus into the chat input (e.g. right after picking a model).
  const [inputFocusSignal, setInputFocusSignal] = useState(0);

  const router = useRouter();
  const { drive } = useSettings();
  const { openChat, setIsOpen: setSidebarOpen } = useAISidebar();
  const narrow = useMediaQuery('(max-width: 600px)', false);
  const [follow, setFollow] = useLocalStorage(FOLLOW_KEY, true);
  const followHost: FollowHost = {
    enabled: () => follow,
    isOpen: subject => router.state.location.search.subject === subject,
    go: async subject => {
      await navigate(constructOpenURL(subject));

      // On a phone the chat and the page don't fit next to each other.
      if (narrow) setSidebarOpen(false);
      else if (fullView) openChat(chatSubject);
    },
    // A replace is the app adjusting the address, not the person leaving.
    onMove: callback =>
      router.history.subscribe(({ action }) => {
        if (action.type !== 'REPLACE') callback();
      }),
  };

  // The full-page chat keeps its run in a registry, so the reply carries on
  // (and is saved) while the reader is on another page. The sidebar takes over
  // a run that is still there.
  const [ongoing] = useState(() =>
    chatSubject ? getRun(chatSubject) : undefined,
  );
  const [work] = useState(
    () => ongoing?.work ?? new ChatWork(store, followHost),
  );

  useEffect(() => {
    work.host = followHost;
  });

  const beginWork = (context: AIMessageContext[] = []) =>
    work.begin(
      drive,
      context.flatMap(item =>
        item.type === 'atomic-resource' ? [item.subject] : [],
      ),
    );

  const { tools: atomicTools } = useAtomicMCPTools({
    work,
    editModel: activeModel,
    hosted: liveActive && !openRouterApiKey,
    onResourceEdited: reportAIEdit,
  });

  const transport = useClientOnlyTransport({
    openRouterAPIKey: openRouterApiKey,
    openRouterZdr,
    ollamaURL: ollamaEndpoint,
    selectedAgent,
    model: activeModel,
    additionalSystemPrompt: selectedAgent.skillsEnabled
      ? getSkillsSystemPromptPart()
      : undefined,
    tools: withCodeMode({
      ...(selectedAgent.canReadAtomicData ? atomicTools.read : {}),
      ...(selectedAgent.canWriteAtomicData ? atomicTools.write : {}),
      ...(selectedAgent.skillsEnabled ? skillTools : {}),
      ...getToolsForAgent(selectedAgent),
    }),
    resolveOutputModalities: getOutputModalities,
    resolveParameterSupport: checkORModelSupport,
    addContextToMessages,
  });

  const handleChatError = (error: Error) => {
    console.error('AI request failed:', error);
    // The provider's own words: "NetworkError when attempting to fetch
    // resource", "401 Unauthorized", "model not found". Rendered next to the
    // input, where the reason belongs.
    lastRequestErrorRef.current = error.message || 'Unknown error';
    setRequestError(lastRequestErrorRef.current);
  };

  const handleChatFinish: ChatRunHandlers['onFinish'] = ({
    message,
    isError,
    messages: _messages,
  }) => {
    work.end();

    if (isError) {
      message.metadata = {
        ...(message.metadata || {}),
        error: lastRequestErrorRef.current ?? 'The response was interrupted.',
      };
    } else if (
      message.role === 'assistant' &&
      !message.parts.some(
        part => part.type === 'text' && part.text.trim().length > 0,
      )
    ) {
      // The model stopped after thinking or calling tools without writing a
      // reply. Without this the chat just ends, which reads as "nothing
      // happened".
      const reason = 'The model finished without writing an answer.';
      const tools = message.parts
        .filter(
          part => part.type.startsWith('tool-') || part.type === 'dynamic-tool',
        )
        .map(part =>
          part.type === 'dynamic-tool'
            ? part.toolName
            : part.type.replace(/^tool-/, ''),
        );
      const steps = message.parts.filter(
        part => part.type === 'step-start',
      ).length;
      const detail = [
        /* @wc-ignore */ `Model: ${activeModel.provider} ${String(activeModel.id ?? '')}`.trim(),
        /* @wc-ignore */ `Steps: ${steps}`,
        /* @wc-ignore */ `Tool calls: ${tools.length ? tools.join(', ') : 'none'}`,
        /* @wc-ignore */ `Last part: ${message.parts.at(-1)?.type ?? 'none'}`,
        /* @wc-ignore */ `Stopped because: ${message.metadata?.finishReason ?? 'unknown'}`,
        /* @wc-ignore */ `Output tokens: ${message.metadata?.outputTokensUsed ?? 'unknown'}`,
      ].join('\n');

      lastRequestErrorRef.current = reason;
      message.metadata = { ...message.metadata, error: reason };
      setRequestError(reason);
      setRequestDetail(detail);
      reportUserFacingFailure(
        /* @wc-ignore */ 'AI finished without an answer',
        {
          detail,
          provider: activeModel.provider,
        },
      );
    } else {
      message.metadata = { ...message.metadata, error: undefined };
      setRequestError(undefined);
      setRequestDetail(undefined);
    }

    setMessages(previous =>
      previous.map(m => (m.id === message.id ? { ...message } : m)),
    );
    onNewMessage(message);

    // A failed request must not spend more quota on compaction.
    if (isError) return;

    const inputTokens = compactionTokens(message.metadata);
    const threshold = autoCompactTokenThresholdRef.current;

    if (threshold !== null && inputTokens > threshold) {
      compact(_messages);
    }
  };

  const runHandlers = {
    onError: handleChatError,
    onFinish: handleChatFinish,
    save: onNewMessage,
  };

  const [run] = useState(() =>
    fullView && chatSubject
      ? (ongoing ??
        createRun(
          chatSubject,
          transport,
          initialMessages ?? [],
          () => store.newLocalId(),
          runHandlers,
          work,
        ))
      : ongoing,
  );

  useEffect(() => {
    if (!run) return;

    run.handlers = runHandlers;
    run.transport = transport;
  });

  useEffect(() => {
    if (!run) return;

    attachRun(run);

    return () => detachRun(run);
  }, [run]);

  const { messages, sendMessage, setMessages, status, stop, regenerate } =
    useChat(
      run
        ? { chat: run.chat }
        : {
            transport,
            messages: initialMessages,
            generateId: () => store.newLocalId(),
            onError: handleChatError,
            onFinish: handleChatFinish,
          },
    );

  // Entries added to the saved chat from another device or tab.
  useLiveChatEntries({
    chatSubject,
    idle: status === 'ready' || status === 'error',
    messages,
    setMessages,
    onSynced: onSyncedMessages,
  });

  // Save streamed progress even when a tool or provider keeps the run open.
  // The persistence layer updates one message and serializes partial/final saves.
  const checkpointRef = useRef({ messages, onNewMessage, status });
  useEffect(() => {
    checkpointRef.current = { messages, onNewMessage, status };
  }, [messages, onNewMessage, status]);
  useEffect(() => {
    if (!prepareToLeave) return;

    prepareToLeave.current = async next => {
      // The same run is picked up again.
      if (run && next === chatSubject) return;
      // An idle chat already persisted its last message in onFinish; only a
      // run still in flight has unsaved progress. Saving again anyway made
      // every switch to another chat wait on a needless write.
      if (['ready', 'error'].includes(checkpointRef.current.status)) return;
      const latest = checkpointRef.current.messages.at(-1);
      await stop();
      if (latest)
        await checkpointRef.current.onNewMessage(structuredClone(latest));
    };
  }, [prepareToLeave, stop, run, chatSubject]);

  useEffect(() => {
    if (status !== 'streaming') return;
    let lastSaved = '';
    const timer = setInterval(() => {
      const latest = checkpointRef.current.messages.at(-1);
      if (!latest || latest.role !== 'assistant' || latest.parts.length === 0)
        return;
      const fingerprint = JSON.stringify(latest);
      if (fingerprint === lastSaved) return;
      lastSaved = fingerprint;
      checkpointRef.current.onNewMessage(structuredClone(latest));
    }, 1000);

    return () => clearInterval(timer);
  }, [status]);

  const [isCompacting, setIsCompacting] = useState(false);
  const [scrollToCompactTrigger, setScrollToCompactTrigger] = useState(0);

  const compact = async (messagesOverride?: AtomicUIMessage[]) => {
    const messagesToCompact = messagesOverride ?? messages;

    if (isCompactingRef.current || messagesToCompact.length < 2) return;

    isCompactingRef.current = true;
    setIsCompacting(true);

    let summaryText: string | undefined;

    try {
      summaryText = await generateConversationSummary(messagesToCompact);
    } catch (e) {
      console.error(e);
      isCompactingRef.current = false;
      setIsCompacting(false);

      return;
    }

    if (!summaryText) {
      isCompactingRef.current = false;
      setIsCompacting(false);

      return;
    }

    const summaryMessage: AtomicUIMessage = {
      id: store.newLocalId(),
      role: 'user',
      parts: [
        {
          type: 'text',
          text: `<conversation-summary>\n${summaryText}\n</conversation-summary>`,
        },
      ],
      metadata: { isSummary: true },
    };

    setMessages([summaryMessage]);
    onCompacted?.(messagesToCompact, summaryMessage);
    setScrollToCompactTrigger(t => t + 1);

    isCompactingRef.current = false;
    setIsCompacting(false);
  };

  const usage = messages.reduce(
    (acc, message) => ({
      input: acc.input + (message.metadata?.inputTokensUsed || 0),
      output: acc.output + (message.metadata?.outputTokensUsed || 0),
    }),
    { input: 0, output: 0 },
  );

  // Text-like files (csv, md, json, ...) are sent as text, so every model takes
  // them. Other files (photos, pdf) need a model that supports them.
  const handleFileUpload = (files: File[]) => {
    const supported = files.filter(
      file =>
        checkModelSupportsImageInput(activeModel) ||
        isTextLikeFile(file.type, file.name),
    );

    if (supported.length < files.length) {
      store.notifyError(
        new Error(
          'This model only takes text files. Choose a model that supports attachments for other files.',
        ),
      );
    }

    if (supported.length) setAttachedFiles(prev => [...prev, ...supported]);
  };

  const removeAttachedFile = (file: File) => {
    setAttachedFiles(prev => prev.filter(f => f !== file));

    if (fileInputRef.current) {
      fileInputRef.current.value = '';
    }
  };

  const handleMentionUpdate = (mentions: MentionItem[]) => {
    // Convert mentions to context items
    const newContextItems: AIMessageContext[] = mentions.map(mention => {
      if (mention.type === 'atomic-resource') {
        return {
          type: mention.type,
          id: crypto.randomUUID(),
          subject: mention.id,
        } as AIAtomicResourceMessageContext;
      } else if (mention.type === 'mcp-resource') {
        return {
          type: mention.type,
          id: crypto.randomUUID(),
          uri: mention.id,
          name: mention.label,
          serverId: mention.serverId,
        } as AIMCPResourceMessageContext;
      } else if (mention.type === 'skill') {
        return {
          type: 'skill',
          id: crypto.randomUUID(),
          name: mention.label,
        } as AISkillMessageContext;
      }

      throw new Error('Invalid mention type');
    });

    setUserSelectedContextItems(newContextItems);
  };

  const checkModelSupportsImageInput = (model: AIModelIdentifier) => {
    if (model.provider === AIProvider.OpenRouter) {
      return checkORModelSupportsImageInput(model.id);
    }

    // We can't know if an ollama is multimodal so we'll just assume it is and have the model handle the failure case.
    return true;
  };

  // Combine both context item lists when needed
  const allContextItems = [
    ...externalContextItems,
    ...userSelectedContextItems,
  ];
  const visibleContextItems = allContextItems.filter(
    item => item.type !== 'skill',
  );

  const handleSubmit = async (inputOverride?: string) => {
    if (liveActive) return;
    const text = inputOverride || userInput;
    setRequestError(undefined);

    // The composer discloses the hosted provider before the user sends. Do not
    // upload context or create a message if recording that choice fails.
    if (activeModel.provider === AIProvider.Hosted && !hostedAI?.consent) {
      try {
        await enableIncludedAI();
      } catch (error) {
        setRequestError(
          error instanceof Error
            ? error.message
            : 'Could not start included AI. Please try again.',
        );

        return;
      }
    }

    if (text.trim() === '/compact') {
      setUserInput('');
      await compact();

      return;
    }

    const context = [...externalContextItems, ...userSelectedContextItems];
    const message: AtomicUIMessage = {
      id: store.newLocalId(),
      role: 'user',
      parts: [
        {
          type: 'text',
          text: text,
        },
      ],
    };

    if (selectedAgent.ragEnabled && messages.length === 0) {
      setIsRagging(true);
      const ragData = await getRAGData(text);

      message.metadata = {
        ...(message.metadata ?? {}),
        serverContext: ragData,
      };

      setIsRagging(false);
    }

    if (attachedFiles) {
      const fileParts = await filesToFileParts(attachedFiles);
      message.parts.push(...fileParts);
    }

    if (context.length > 0) {
      message.metadata = {
        ...(message.metadata ?? {}),
        userContext: context,
      };

      setUserSelectedContextItems([]);
      setExternalContextItems([]);
    }

    onNewMessage(message);
    lastRequestErrorRef.current = undefined;
    beginWork(context);
    sendMessage(message);
    setAttachedFiles([]);

    if (chatSubject) {
      setLastUsedAgentForChat(chatSubject, selectedAgent.id);
    } else {
      setLastUsedSidebarAgent(selectedAgent.id);
    }
  };

  /**
   * "Try again" after a failed request. Regenerating throws the half reply
   * away: the thinking that already streamed vanishes, and tool calls that
   * already ran (resources created, edits made) run a second time. When the
   * failed reply holds anything, ask the model to carry on from it instead.
   */
  const retryLastReply = () => {
    const last = messages.at(-1);
    const hasProgress =
      last?.role === 'assistant' &&
      last.parts.some(
        part =>
          part.type !== 'step-start' &&
          !(part.type === 'text' && !part.text.trim()),
      );

    beginWork();

    if (hasProgress) {
      void sendMessage();
    } else {
      regenerate();
    }
  };

  const regenerateMessage = async (message: AtomicUIMessage) => {
    await onRegenerateMessage(message);

    // If the message is historical (before the summary), it isn't in useChat's
    // internal messages. Restore those messages so regenerate() can find the ID.
    if (historicalMessageIds.has(message.id)) {
      const historicalList = historicalMessages ?? [];
      const targetIndex = historicalList.findIndex(m => m.id === message.id);

      if (targetIndex !== -1) {
        setMessages(historicalList.slice(0, targetIndex + 1));
      }
    }

    beginWork(message.metadata?.userContext);
    regenerate({
      messageId: message.id,
    });
  };

  const deleteMessage = (message: AtomicUIMessage) => {
    if (message.metadata?.isSummary) {
      const restored = [
        ...(historicalMessages ?? []),
        ...messages.filter(m => m.id !== message.id),
      ];
      setMessages(restored);
      onSummaryDeleted?.(restored);
      onDeleteMessage(message);

      return;
    }

    onDeleteMessage(message);
    setMessages(prev => prev.filter(m => m !== message));
  };

  useOnValueChange(() => {
    if (!chatSubject) return;

    const initialAgent = getInitialAgent(false, chatSubject);

    setSelectedAgent(initialAgent);
    setActiveModel(initialAgent.model ?? defaultChatModel);
  }, [chatSubject, defaultChatModel]);

  useOnValueChange(() => {
    if (!selectedAgent.model) {
      setActiveModel(defaultChatModel);
    }
  }, [defaultChatModel]);

  // Settings can edit or delete an agent while this chat remains open.
  useOnValueChange(() => {
    const agent =
      agents.find(item => item.id === selectedAgent.id) ??
      getInitialAgent(!chatSubject, chatSubject);
    setSelectedAgent(agent);
    setActiveModel(agent.model ?? defaultChatModel);
  }, [JSON.stringify(agents)]);

  useOnValueChange(() => {
    if (!voiceEnabled) setLiveActive(false);
  }, [voiceEnabled]);

  const autoSubmittedRef = useRef(false);

  useEffect(() => {
    if (autoSubmittedRef.current || !autoSubmitMessage) return;
    if (messages.length > 0) return;

    autoSubmittedRef.current = true;

    if (
      !canUseInput ||
      (activeModel.provider === AIProvider.Hosted && !hostedAI?.consent)
    ) {
      // Keep an app handoff editable while the user configures a provider.
      // Do not discard the request or attempt a generation without one.
      setUserInput(autoSubmitMessage);
      setHandoffDraft(autoSubmitMessage);

      return;
    }

    handleSubmit(autoSubmitMessage);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [autoSubmitMessage]);

  const handleSelectAgent = (agent: AIAgent) => {
    setSelectedAgent(agent);
    setActiveModel(agent.model ?? defaultChatModel);
  };

  const isEmptyChat = messages.length === 0;
  const totalTokensUsed = usage.input + usage.output;

  // Historical messages are shown in the UI but excluded from the active message list.
  const historicalMessageIds = new Set(
    (historicalMessages ?? []).map(m => m.id),
  );
  const visibleMessages = messages.filter(
    m => m.metadata?.isSummary || !historicalMessageIds.has(m.id),
  );

  useEffect(() => {
    const percent = selectedAgent.autoCompactThresholdPercent ?? 80;
    autoCompactTokenThresholdRef.current = getAutoCompactTokenThreshold(
      modelContextLength,
      percent,
    );
  }, [selectedAgent.autoCompactThresholdPercent, modelContextLength]);

  // The full page also shows messages from before the last compaction.
  // Search only human-readable text, never tool payloads or reasoning.
  const findRows = useMemo(() => {
    if (!fullView || !chatSubject) return [];
    const chat = store.getResourceLoading(chatSubject);
    const history = historicalMessages ?? [];
    const past = new Set(history.map(m => m.id));

    return [...history, ...messages.filter(m => !past.has(m.id))]
      .filter(
        m =>
          !m.metadata?.isSummary &&
          (m.role === 'user' || m.role === 'assistant'),
      )
      .map(m => ({
        id: m.id,
        savedId: savedMessageId(chat, m),
        text: m.parts
          .flatMap(p => (p.type === 'text' ? [p.text] : []))
          .join('\n'),
      }));
  }, [store, fullView, chatSubject, historicalMessages, messages]);
  const find = useChatFind(fullView ? chatSubject : undefined, findRows);

  const followToggle = (
    <FollowToggle title='Opens what the assistant makes or changes, so you can watch. It stops when you go somewhere yourself.'>
      <Checkbox checked={follow} onChange={setFollow} />
      Follow along
    </FollowToggle>
  );

  return (
    <ChatWindow fullView={fullView} empty={messages.length === 0}>
      {renderHeader ? renderHeader(find) : children}
      <ChatMessagesContainer
        activeMatch={find.activeId}
        enableAutoScroll={status === 'streaming' || liveActive}
        scrollToCompactTrigger={scrollToCompactTrigger}
        fullView={fullView}
      >
        {historicalMessages && historicalMessages.length > 0 && (
          <>
            {historicalMessages.map(message => (
              <HistoricalMessageWrapper key={message.id}>
                <AIChatMessage
                  message={message}
                  onDeleteMessage={deleteMessage}
                  onRegenerateMessage={regenerateMessage}
                />
              </HistoricalMessageWrapper>
            ))}
          </>
        )}
        {visibleMessages.map(message => (
          <AIChatMessage
            key={message.id}
            message={message}
            hideError={Boolean(
              requestError &&
              message.id === messages.at(-1)?.id &&
              message.metadata?.error === requestError,
            )}
            onDeleteMessage={deleteMessage}
            onRegenerateMessage={regenerateMessage}
          />
        ))}
      </ChatMessagesContainer>
      <Column gap='0.5rem' style={{ minWidth: 0 }}>
        {(status === 'streaming' || (status === 'submitted' && !isRagging)) && (
          <Row center gap='0.2ch'>
            <GeneratingIndicator text='Generating' />
            <IconButton title='Stop generating' onClick={stop}>
              <FaXmark />
            </IconButton>
            {selectedAgent.canWriteAtomicData && followToggle}
          </Row>
        )}
        {status !== 'streaming' && isRagging && (
          <Row center gap='0.2ch'>
            <GeneratingIndicator text='Gathering context' />
          </Row>
        )}
        {isCompacting && (
          <Row center gap='0.2ch'>
            <GeneratingIndicator text='Compacting context' />
          </Row>
        )}
        {!readonly && (
          <>
            {activeModel.provider === AIProvider.Hosted &&
              hostedAI &&
              !hostedAI.consent && (
                <span>
                  By sending, you enable included AI. Your messages and selected
                  document context are sent through Atomic to its AI providers.
                </span>
              )}
            {providerNotice && !liveActive && (
              <ProviderNotice>
                <span>{providerNotice}</span>
                {creditPurchaseUrl && !hostedAI?.remaining_micros && (
                  <ButtonLink
                    href={creditPurchaseUrl}
                    target='_blank'
                    rel='noopener noreferrer'
                  >
                    Buy AI credits
                  </ButtonLink>
                )}
                {accountServiceHost &&
                  activeModel.provider === AIProvider.OpenRouter && (
                    <Button onClick={() => openSaveWorkDialog()}>
                      Sign in
                    </Button>
                  )}
                <Button onClick={openAISettings}>
                  {hostedAI?.enabled
                    ? 'Advanced AI settings'
                    : 'Set up a model'}
                </Button>
              </ProviderNotice>
            )}
            {requestError && (
              <ProviderNotice role='alert'>
                <span>
                  {`No answer from ${providerLabel}: ${requestError}`}
                </span>
                {requestDetail && (
                  <details>
                    <summary>Details</summary>
                    <pre>{requestDetail}</pre>
                  </details>
                )}
                {creditPurchaseUrl &&
                  /not enough ai credits/i.test(requestError) && (
                    <ButtonLink
                      href={creditPurchaseUrl}
                      target='_blank'
                      rel='noopener noreferrer'
                    >
                      Buy AI credits
                    </ButtonLink>
                  )}
                <Button
                  onClick={() => {
                    setRequestError(undefined);

                    if (
                      activeModel.provider === AIProvider.Hosted &&
                      !hostedAI?.consent
                    ) {
                      void handleSubmit();
                    } else {
                      retryLastReply();
                    }
                  }}
                >
                  Try again
                </Button>
              </ProviderNotice>
            )}
            <ChatInputWrapper
              data-testid='assistant-file-dropzone'
              onDragEnterCapture={event => {
                if (
                  !event.dataTransfer.types.includes(/* @wc-ignore */ 'Files')
                )
                  return;
                event.preventDefault();
                fileDragDepth.current += 1;
                setDraggingFiles(true);
              }}
              onDragOverCapture={event => {
                if (
                  !event.dataTransfer.types.includes(/* @wc-ignore */ 'Files')
                )
                  return;
                event.preventDefault();
                event.dataTransfer.dropEffect = 'copy';
              }}
              onDragLeaveCapture={event => {
                if (
                  !event.dataTransfer.types.includes(/* @wc-ignore */ 'Files')
                )
                  return;
                fileDragDepth.current = Math.max(0, fileDragDepth.current - 1);
                if (!fileDragDepth.current) setDraggingFiles(false);
              }}
              onDropCapture={event => {
                if (
                  !event.dataTransfer.types.includes(/* @wc-ignore */ 'Files')
                )
                  return;
                event.preventDefault();
                event.stopPropagation();
                fileDragDepth.current = 0;
                setDraggingFiles(false);

                handleFileUpload(Array.from(event.dataTransfer.files));
              }}
            >
              {draggingFiles && (
                <FileDropOverlay role='status'>
                  Drop files to attach
                </FileDropOverlay>
              )}
              <Column
                fullWidth
                gap='none'
                style={{ position: 'relative', minWidth: 0 }}
              >
                <FloatingChatWidgetsContainer>
                  {attachedFiles.length > 0 && (
                    <Row gap='1ch' wrapItems>
                      {attachedFiles.map(file => (
                        <AttachmentPreview key={file.name}>
                          <Row gap='1ch' center>
                            <FaFile />
                            <span>{file.name}</span>
                          </Row>
                          <IconButton
                            title='Remove file'
                            onClick={() => removeAttachedFile(file)}
                            size='small'
                          >
                            <FaXmark />
                          </IconButton>
                        </AttachmentPreview>
                      ))}
                    </Row>
                  )}
                </FloatingChatWidgetsContainer>
                {visibleContextItems.length > 0 && (
                  <ContextItemRow wrapItems center gap='1ch'>
                    {visibleContextItems.map(item => (
                      <MessageContextItem
                        key={item.id}
                        contextItem={item}
                        onRemove={
                          // Only allow removing external context items, normal items are removed via the input.
                          externalContextItems.some(x => x.id === item.id)
                            ? () => {
                                setExternalContextItems(prev => {
                                  const newList = prev.filter(
                                    i => i.id !== item.id,
                                  );

                                  if (newList.length === prev.length) {
                                    return prev;
                                  }

                                  return newList;
                                });
                              }
                            : undefined
                        }
                      />
                    ))}
                  </ContextItemRow>
                )}
                <React.Suspense
                  fallback={<InputFallback $large={isEmptyChat && fullView} />}
                >
                  <AIChatInput
                    prefill={handoffDraft}
                    large={isEmptyChat && fullView}
                    focusSignal={inputFocusSignal}
                    // Never block typing — only the SEND is gated on an available
                    // provider (the notice above the input explains why).
                    disabled={false}
                    disableSubmit={!canUseInput || liveActive}
                    hasFiles={attachedFiles.length > 0}
                    onMentionUpdate={handleMentionUpdate}
                    onChange={setUserInput}
                    onSubmit={handleSubmit}
                    onCompact={compact}
                    onEditModel={() => {
                      focusModelOnOpen.current = true;
                      setControlsOpen(true);
                    }}
                    onEditAgent={() => openAISettings()}
                    onFileAdded={handleFileUpload}
                    rightAlignedChildren={
                      vectorIndexing && (
                        <IndexingIndicator center gap='0.5rem'>
                          <Spinner size='1.1rem' inheritColor />
                          <span>Indexing</span>
                        </IndexingIndicator>
                      )
                    }
                  >
                    <Row
                      gap='0.5rem'
                      style={{
                        minWidth: 0,
                        overflow: 'hidden',
                        flexWrap: 'nowrap',
                        flex: 1,
                      }}
                    >
                      <Popover
                        open={controlsOpen}
                        onOpenChange={open => {
                          setControlsOpen(open);
                          if (open)
                            window.dispatchEvent(
                              new Event(HOSTED_AI_USAGE_EVENT),
                            );
                        }}
                        onOpenAutoFocus={event => {
                          if (!focusModelOnOpen.current) return;
                          focusModelOnOpen.current = false;
                          event.preventDefault();
                          const input =
                            modelSelectContainerRef.current?.querySelector(
                              'input',
                            );
                          input?.focus();
                          input?.select();
                        }}
                        onCloseAutoFocus={event => {
                          if (!focusInputOnClose.current) return;
                          focusInputOnClose.current = false;
                          event.preventDefault();
                          setInputFocusSignal(n => n + 1);
                        }}
                        side='top'
                        Trigger={
                          <PopoverTrigger asChild>
                            <IconButton title='AI Chat options'>
                              <FaSliders />
                            </IconButton>
                          </PopoverTrigger>
                        }
                      >
                        <ChatControls>
                          <strong>AI Chat options</strong>
                          <ControlLabel>Agent</ControlLabel>
                          <BasicSelect
                            aria-label='Chat agent'
                            value={selectedAgent.id}
                            onChange={event => {
                              if (event.target.value === 'settings') {
                                void openAISettings();

                                return;
                              }

                              const agent = agents.find(
                                item => item.id === event.target.value,
                              );
                              if (agent) handleSelectAgent(agent);
                            }}
                          >
                            {agents.map(agent => (
                              <option key={agent.id} value={agent.id}>
                                {agent.name}
                              </option>
                            ))}
                            <option value='settings'>AI settings…</option>
                          </BasicSelect>
                          {voiceEnabled && (
                            <>
                              <ControlLabel>Microphone</ControlLabel>
                              <MicrophoneSelect />
                            </>
                          )}
                          <ControlLabel>Model</ControlLabel>
                          {hostedAI?.enabled &&
                          !openRouterApiKey &&
                          !ollamaUrl ? (
                            <span>Included AI · model managed by Atomic</span>
                          ) : (
                            <ModelSelectWrapper ref={modelSelectContainerRef}>
                              <ComboBox
                                ariaLabel='Model'
                                selectedItem={`${activeModel.provider}:${activeModel.id}`}
                                options={combinedModelOptions}
                                onSelect={value => {
                                  if (!value) return;
                                  const [providerStr, ...idParts] =
                                    value.split(':');
                                  const id = idParts.join(':');
                                  const provider =
                                    providerStr === 'hosted'
                                      ? AIProvider.Hosted
                                      : providerStr === 'openrouter'
                                        ? AIProvider.OpenRouter
                                        : AIProvider.Ollama;
                                  const newModel = { id, provider };
                                  setActiveModel(newModel);

                                  // Persist the choice to whichever source the chat reads
                                  // on open (`agent.model ?? defaultChatModel`), so it
                                  // survives refreshes and new chats.
                                  if (selectedAgent.model) {
                                    const updatedAgent = {
                                      ...selectedAgent,
                                      model: newModel,
                                    };
                                    setSelectedAgent(updatedAgent);
                                    saveAgents(
                                      agents.map(a =>
                                        a.id === updatedAgent.id
                                          ? updatedAgent
                                          : a,
                                      ),
                                    );
                                  } else {
                                    setDefaultChatModel(newModel);
                                  }

                                  // Remember this model so it surfaces at the top next time.
                                  setRecentModelValues(prev =>
                                    [
                                      value,
                                      ...prev.filter(v => v !== value),
                                    ].slice(0, 5),
                                  );
                                  // Move focus to the chat input so the user can type right away.
                                  focusInputOnClose.current = true;
                                  setControlsOpen(false);
                                }}
                              />
                            </ModelSelectWrapper>
                          )}
                          {selectedAgent.canWriteAtomicData && followToggle}
                          {hostedAI?.enabled && (
                            <HostedAICredits
                              status={hostedAI}
                              portalUrl={
                                new URL(
                                  getManagedApiBase(),
                                  window.location.origin,
                                ).origin
                              }
                            />
                          )}
                          {showTokenUsage && totalTokensUsed > 0 && (
                            <TokensUsed>
                              Tokens used:{' '}
                              {nummberFormatter.format(usage.input)} input,{' '}
                              {nummberFormatter.format(usage.output)} output
                            </TokensUsed>
                          )}
                          <SettingsLink
                            href={paths.aiSettings}
                            onClick={event => {
                              if (
                                event.metaKey ||
                                event.ctrlKey ||
                                event.shiftKey ||
                                event.altKey
                              )
                                return;
                              event.preventDefault();
                              navigate(paths.aiSettings);
                              setControlsOpen(false);
                            }}
                          >
                            AI settings
                          </SettingsLink>
                        </ChatControls>
                      </Popover>
                      {voiceEnabled && (
                        <LiveConversation
                          transcriptionModel={transcriptionModel}
                          microphoneId={microphoneId}
                          apiKey={openRouterApiKey}
                          onConfigure={() => openAISettings()}
                          messages={messages}
                          busy={
                            status === 'streaming' || status === 'submitted'
                          }
                          delegate={(history, signal) => {
                            beginWork();

                            return transport
                              .runLiveTask(history, signal)
                              .finally(() => work.end());
                          }}
                          onActive={setLiveActive}
                          takeContext={() => {
                            const context = [
                              ...externalContextItems,
                              ...userSelectedContextItems,
                            ];

                            if (context.length > 0) {
                              setUserSelectedContextItems([]);
                              setExternalContextItems([]);
                            }

                            return context;
                          }}
                          onTranscript={message => {
                            setMessages(previous =>
                              previous.some(m => m.id === message.id)
                                ? previous.map(m =>
                                    m.id === message.id ? message : m,
                                  )
                                : [...previous, message],
                            );
                            Promise.resolve(onNewMessage(message)).catch(
                              error => {
                                console.error(
                                  'Could not save voice transcript:',
                                  error,
                                );
                                setRequestError(
                                  'Could not save the voice transcript.',
                                );
                              },
                            );
                          }}
                        />
                      )}
                      <>
                        <input
                          multiple
                          type='file'
                          ref={fileInputRef}
                          onChange={e => {
                            if (!e.target.files) return;

                            handleFileUpload(Array.from(e.target.files));
                          }}
                          style={{ display: 'none' }}
                        />
                        <IconButton
                          title='Attach file'
                          onClick={() => fileInputRef.current?.click()}
                        >
                          <FaPaperclip />
                        </IconButton>
                      </>
                    </Row>
                  </AIChatInput>
                </React.Suspense>
              </Column>
            </ChatInputWrapper>
          </>
        )}
      </Column>

      {!readonly && <AISetupPanel />}
    </ChatWindow>
  );
};

const nummberFormatter = new Intl.NumberFormat(undefined, {});

const filesToFileParts = (files: File[]): Promise<FileUIPart[]> =>
  Promise.all(
    files.map(
      file =>
        new Promise<FileUIPart>((resolve, reject) => {
          const reader = new FileReader();

          reader.onload = (loadEvent: ProgressEvent<FileReader>) => {
            resolve({
              type: 'file',
              mediaType: file.type,
              filename: file.name,
              url: loadEvent.target?.result as string,
            });
          };

          reader.onerror = (error: ProgressEvent<FileReader>) => {
            reject(error);
          };

          reader.readAsDataURL(file);
        }),
    ),
  );

const FileDropOverlay = styled.div`
  position: absolute;
  inset: 0;
  z-index: 10;
  pointer-events: none;
  display: grid;
  place-items: center;
  padding: 1rem;
  text-align: center;
  border: 2px dashed ${p => p.theme.colors.main};
  border-radius: ${p => p.theme.radius};
  background: ${p => p.theme.colors.bg};
  color: ${p => p.theme.colors.text};
`;

const ChatInputWrapper = styled.div`
  background-color: ${p => p.theme.colors.bg};
  padding: ${p => p.theme.size(2)};
  border-radius: ${p => p.theme.radius};
  border: solid 1px ${p => p.theme.colors.bg2};
  display: flex;
  flex: 1;
  align-items: flex-end;
  gap: ${p => p.theme.size()};
  position: relative;
  min-width: 0;

  @media (max-width: 600px) {
    padding: 0.25rem;
  }

  ${transition('border-color')}
  &:focus-within {
    border-color: ${p => p.theme.colors.main};
  }

  textarea {
    height: 100%;
  }
`;

const AttachmentPreview = styled.div`
  display: flex;
  align-items: center;
  justify-content: space-between;
  background-color: ${p => p.theme.colors.bg};
  padding: ${p => p.theme.size(1)};
  border-radius: ${p => p.theme.radius};
  font-size: 0.8rem;
  box-shadow: 0 2px 5px rgba(0, 0, 0, 0.1);
`;

const ChatWindow = styled.div<{ fullView?: boolean; empty?: boolean }>`
  ${p => p.fullView && `background-color: ${p.theme.colors.bgBody};`}
  padding: ${p => (p.fullView ? p.theme.size() : 0)};
  padding-top: ${p => (p.fullView ? p.theme.size(2) : 0)};
  position: relative;
  display: grid;
  grid-template-columns: minmax(0, 1fr);
  grid-template-rows: ${p =>
    p.empty && p.fullView
      ? 'auto minmax(0, 1fr) auto minmax(0, 1fr)'
      : 'auto minmax(0, 1fr) auto'};
  /* Unquoted, or the browser discards the declaration and the grid sizes to
     its own content: the 1fr message row has nothing to expand into, so the
     composer stops sitting at the bottom of the panel and slides up under the
     last reply. */
  height: 100%;
  min-height: 0;
  min-width: 0;
  width: min(100%, 70rem);
  margin-inline: auto;
  gap: 1rem;

  pre {
    white-space: pre-wrap;
    word-break: break-word;
  }

  @media (max-width: 600px) {
    padding: ${p => (p.fullView ? '0.25rem' : 0)};
    gap: 0.25rem;
    grid-template-rows: auto minmax(0, 1fr) auto;
  }
`;

const ChatControls = styled(Column)`
  padding: 0.75rem;
  width: min(22rem, calc(100vw - 2rem));
  box-sizing: border-box;
  gap: 0.5rem;
  align-items: stretch;

  > button {
    text-align: left;
    padding: 0.6rem;
    border: 1px solid ${p => p.theme.colors.bg2};
    border-radius: ${p => p.theme.radius};
  }
`;

const FollowToggle = styled(Checkbox.Label)`
  font-size: 0.8rem;
  color: ${p => p.theme.colors.textLight};

  &:not(${ChatControls} &) {
    margin-inline-start: auto;
  }
`;

const ControlLabel = styled.span`
  font-size: 0.8rem;
  color: ${p => p.theme.colors.textLight};
`;

const SettingsLink = styled.a`
  border-top: 1px solid ${p => p.theme.colors.bg2};
  padding-top: 0.75rem;
  margin-top: 0.25rem;
`;

const TokensUsed = styled.p`
  margin: 0;
  font-size: 0.8rem;
  color: ${p => p.theme.colors.textLight};
`;

const ProviderNotice = styled.div`
  display: flex;
  align-items: center;
  justify-content: space-between;
  flex-wrap: wrap;
  gap: 0.5rem;
  margin-bottom: 0.5rem;
  padding: ${p => p.theme.size(2)} ${p => p.theme.size(3)};
  border-radius: ${p => p.theme.radius};
  background-color: ${p => p.theme.colors.alert}1a;
  border: 1px solid ${p => p.theme.colors.alert}55;
  color: ${p => p.theme.colors.text};
  font-size: 0.85rem;

  span {
    min-width: 0;
  }
`;

const FloatingChatWidgetsContainer = styled.div`
  display: flex;
  flex-direction: column;
  height: fit-content;
  gap: ${p => p.theme.size(2)};
  position: absolute;
  width: 100%;
  bottom: calc(100% + ${p => p.theme.size(3)});
  left: 0;
  right: 0;
  z-index: 10;
`;

const ContextItemRow = styled(Row)`
  padding-inline: ${p => p.theme.size(2)};
`;

const IndexingIndicator = styled(Row)`
  color: ${p => p.theme.colors.textLight};
`;

/**
 * Animates from full opacity (in-viewport) to dim (above viewport) as the message
 * exits by scrolling upward. The exit range covers exactly the height of the element
 * crossing the viewport's top edge, so the fade-out is proportional to scroll distance.
 * animation-fill-mode: both keeps it dim when above the viewport and bright when in view.
 */
const historicalExitFade = keyframes`
  from { opacity: 1; }
  to { opacity: 0.2; }
`;

const HistoricalMessageWrapper = styled.div`
  animation: ${historicalExitFade} linear both;
  animation-timeline: view();
  animation-range: exit 0% exit 80%;
`;

const ModelSelectWrapper = styled.div`
  min-width: 0;
  flex: 1.5;
  flex-shrink: 1;

  & > div {
    width: 100%;
  }
`;

/**
 * Holds the input's place while its editor chunk streams in. Without a
 * boundary here the lazy import suspended the whole chat, so opening a
 * conversation waited on the editor before showing any message.
 */
const InputFallback = styled.div<{ $large: boolean }>`
  min-height: ${p => (p.$large ? '8rem' : '3.5rem')};
`;
