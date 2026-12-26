import {
  createContext,
  ReactNode,
  useContext,
  useCallback,
  useEffect,
  useMemo,
  useState,
  type JSX,
} from 'react';
import { useLocalNetworkBlocked } from '@helpers/localNetworkAccess';
import { useLocalStorage } from '../../hooks/useLocalStorage';
import { AIProvider } from './aiContstants';
import type { AIModelIdentifier, MCPServer } from '@chunks/AI/types';
import { useAgentSetting } from '@helpers/agentSettings';
import { isRunningInTauri } from '@helpers/tauri';
import { listStdioServers } from '@helpers/mcpStdio';
import {
  defaultMCPServers,
  mergeDefaultMCPServers,
} from '@chunks/AI/defaultMCPServers';
import { useOllamaModels, type OllamaStatus } from './useOllamaModels';
import {
  DEFAULT_CHAT_MODEL,
  resolveChatModel,
  resolveModelChoice,
  type ProviderConfig,
} from './resolveChatModel';
import { useHostedAI } from './useHostedAI';
import { enableHostedAI, type HostedAIStatus } from '@helpers/managed/ai';
import { showWebAI } from '../../embed/settings';
import { isHostedDistribution } from '@helpers/managedServer';
import {
  hasManagedSession,
  onManagedLogout,
  onManagedSessionChanged,
} from '@helpers/managed/session';

/**
 * Whether someone is signed in to the account service. Unknown (`undefined`)
 * until the first answer arrives.
 */
function useSignedIn(): boolean | undefined {
  const [signedIn, setSignedIn] = useState<boolean>();

  useEffect(() => {
    let active = true;

    const refresh = () => {
      hasManagedSession()
        .catch(() => false)
        .then(value => {
          if (active) setSignedIn(value);
        });
    };

    refresh();

    const removeChanged = onManagedSessionChanged(refresh);

    const removeLogout = onManagedLogout(() => setSignedIn(false));

    return () => {
      active = false;
      removeChanged();
      removeLogout();
    };
  }, []);

  return signedIn;
}

/** Cheap enough for small jobs such as chat titles. */
const OPENROUTER_SMALL_MODEL: AIModelIdentifier = {
  id: 'google/gemma-3-4b-it',
  provider: AIProvider.OpenRouter,
};

interface AISettingsContextType {
  hostedAI?: HostedAIStatus;
  enableIncludedAI: () => Promise<void>;
  /** Enable all AI features in the app */
  enableAI: boolean;
  /** The saved switch, even when a guest in a hosted build cannot use AI yet */
  enableAISetting: boolean;
  /** Hosted build, not signed in and no provider of their own: AI waits for one of those */
  needsAccountForAI: boolean;
  setEnableAI: (b: boolean) => void;
  openRouterZdr: boolean;
  setOpenRouterZdr: (enabled: boolean) => void;
  voiceEnabled: boolean;
  setVoiceEnabled: (enabled: boolean) => void;
  transcriptionModel: string;
  setTranscriptionModel: (model: string) => void;
  /** Device id of the microphone used for voice input, empty for the system default */
  microphoneId: string;
  setMicrophoneId: (id: string) => void;
  /** List of MCP servers, including the local ones kept by the desktop app */
  mcpServers: MCPServer[];
  /** Update the list of MCP servers. Local (stdio) ones are not stored here. */
  setMcpServers: (servers: MCPServer[]) => void;
  /** Reload the local MCP servers after the desktop app changed its list */
  refreshStdioServers: () => Promise<void>;
  /** Whether to show the token usage in AI chats */
  showTokenUsage: boolean;
  setShowTokenUsage: (b: boolean) => void;
  /**
   * The model chats use by default: the chosen one, or one of another provider
   * while the chosen provider is not set up. See `resolveChatModel`.
   */
  defaultChatModel: AIModelIdentifier;
  setDefaultChatModel: (model: AIModelIdentifier) => void;
  /** The model to use for an agent's own choice, or the default without one. */
  effectiveModel: (choice: AIModelIdentifier | undefined) => AIModelIdentifier;
  /** Providers that are set up, whether or not they can be reached now. */
  configuredProviders: AIProvider[];
  /** The provider is set up and can answer. */
  isProviderAvailable: (provider: AIProvider) => boolean;
  /** The OpenRouter API key for making requests to OpenRouter */
  openRouterApiKey: string | undefined;
  /** Adding a key also chooses OpenRouter for new chats. */
  setOpenRouterApiKey: (key: string | undefined) => void;
  /** The Ollama URL as configured. Only for settings inputs and notices. */
  ollamaUrl: string | undefined;
  /**
   * The Ollama URL that is safe to contact: `ollamaUrl`, or undefined while the
   * browser would ask for local network access before the user was told why.
   * Everything that talks to Ollama uses this.
   */
  ollamaEndpoint: string | undefined;
  /** `ollamaUrl` is configured but held back by the local network gate. */
  ollamaBlocked: boolean;
  /** What Ollama answered to the last check. */
  ollamaStatus: OllamaStatus;
  /** Ollama is set up, but has not been checked yet. */
  ollamaChecking: boolean;
  setOllamaUrl: (url: string | undefined) => void;
  shouldGenerateTitles: boolean;
  setShouldGenerateTitles: (b: boolean) => void;
  /** For small jobs such as chat titles; follows the default chat model. */
  genFeaturesModel: AIModelIdentifier;
}

interface ProviderProps {
  children: ReactNode;
}

const initialState: AISettingsContextType = {
  enableIncludedAI: async () => {},
  openRouterZdr: false,
  setOpenRouterZdr: () => undefined,
  voiceEnabled: true,
  setVoiceEnabled: () => undefined,
  transcriptionModel: 'openai/whisper-1',
  setTranscriptionModel: () => undefined,
  microphoneId: '',
  setMicrophoneId: () => undefined,
  enableAI: true,
  enableAISetting: true,
  needsAccountForAI: false,
  setEnableAI: () => undefined,
  mcpServers: defaultMCPServers,
  setMcpServers: () => undefined,
  refreshStdioServers: async () => undefined,
  showTokenUsage: true,
  setShowTokenUsage: () => undefined,
  defaultChatModel: DEFAULT_CHAT_MODEL,
  setDefaultChatModel: () => undefined,
  effectiveModel: choice => choice ?? DEFAULT_CHAT_MODEL,
  configuredProviders: [],
  isProviderAvailable: () => false,
  openRouterApiKey: undefined,
  setOpenRouterApiKey: () => undefined,
  // Unset until the user asks for local AI — see the note on the real default
  // in `AISettingsContextProvider` below.
  ollamaUrl: undefined,
  ollamaEndpoint: undefined,
  ollamaBlocked: false,
  ollamaStatus: {},
  ollamaChecking: false,
  setOllamaUrl: () => undefined,
  shouldGenerateTitles: true,
  setShouldGenerateTitles: () => undefined,
  genFeaturesModel: OPENROUTER_SMALL_MODEL,
};

const isStored = (server: MCPServer) => server.transport !== 'stdio';

/**
 * The context must be provided by wrapping a high level React element in
 * <AISettingsContext.Provider value={new AISettingsContextType}>
 */
const AISettingsContext = createContext<AISettingsContextType>(initialState);

/** Create a provider for AI settings */
export const AISettingsContextProvider = (
  props: ProviderProps,
): JSX.Element => {
  const [enableAISetting, setEnableAI] = useLocalStorage(
    'atomic.ai.enabled',
    true,
  );
  // The app's web view has no AI of its own; see `showWebAI`.
  const hostedBuild = isHostedDistribution();
  const signedIn = useSignedIn();
  const [storedMcpServers, setStoredMcpServers] = useAgentSetting<MCPServer[]>(
    'atomic.ai.mcpServers',
    defaultMCPServers,
  );
  // Deliberately unset by default, even though `http://localhost:11434` is the
  // address almost every Ollama install uses — it stays as the input's
  // placeholder, and becomes the URL when someone picks Ollama.
  //
  // A default here is not inert: this provider is mounted app-wide and runs a
  // reachability probe against the URL (`useOllamaModels` below), so a
  // default meant every visitor's browser fetched `localhost:11434` on page
  // load. Browsers now gate requests from a public origin into the loopback
  // address space, so opening any page raised "<site> wants to access other
  // apps and services on this device" — before the visitor had asked for
  // anything AI-related. Beyond being alarming for someone who just opened a
  // document, a reflexive "Block" is remembered per-site and then silently
  // breaks Ollama for the people who actually want it.
  //
  // Unset means no probe (`useOllamaModels` returns early on a falsy URL),
  // so the permission prompt only ever appears in response to someone
  // deliberately configuring local AI.
  const [ollamaUrl, setOllamaUrl] = useLocalStorage<string | undefined>(
    'atomic.ai.ollama-url',
    undefined,
  );
  const [showTokenUsage, setShowTokenUsage] = useLocalStorage(
    'atomic.ai.showTokenUsage',
    true,
  );
  const [openRouterApiKey, storeOpenRouterApiKey] = useAgentSetting<
    string | undefined
  >('atomic.ai.openrouter-api-key', undefined);

  const [openRouterZdr, setOpenRouterZdr] = useLocalStorage(
    'atomic.ai.openRouterZdr',
    false,
  );
  const [voiceEnabled, setVoiceEnabled] = useLocalStorage(
    'atomic.ai.voiceEnabled',
    true,
  );
  const [transcriptionModel, setTranscriptionModel] = useLocalStorage(
    'atomic.ai.transcriptionModel',
    'openai/whisper-1',
  );
  const [microphoneId, setMicrophoneId] = useLocalStorage(
    'atomic.ai.microphoneId',
    '',
  );

  const [storedDefaultChatModel, setDefaultChatModel] =
    useLocalStorage<AIModelIdentifier>(
      'atomic.ai.defaultChatModel',
      DEFAULT_CHAT_MODEL,
    );

  const setOpenRouterApiKey = (key: string | undefined) => {
    storeOpenRouterApiKey(key);

    if (key) {
      setDefaultChatModel(model =>
        model.provider === AIProvider.OpenRouter ? model : DEFAULT_CHAT_MODEL,
      );
    }
  };

  const [shouldGenerateTitles, setShouldGenerateTitles] = useLocalStorage(
    'atomic.ai.shouldGenerateTitles',
    true,
  );

  // A hosted build includes AI, but only with an account. A guest would only
  // meet "Can't reach atomic.place", so AI stays hidden until they register,
  // unless they brought a provider of their own.
  const guestInHostedBuild =
    hostedBuild && signedIn === false && !openRouterApiKey && !ollamaUrl;
  const enableAI = enableAISetting && showWebAI() && !guestInHostedBuild;

  const { hostedAI, setHostedAI } = useHostedAI();
  // SaaS is ready immediately; consent is recorded on the first explicit send,
  // after the inline disclosure, rather than through a setup wizard.
  const hostedModelId = hostedAI?.enabled ? hostedAI.model : undefined;
  const ollamaBlocked = useLocalNetworkBlocked(ollamaUrl);
  const ollamaEndpoint = ollamaBlocked ? undefined : ollamaUrl;
  const { checking: ollamaChecking, ...ollamaStatus } =
    useOllamaModels(ollamaEndpoint);
  const ollamaModels = ollamaStatus.models;
  const providerConfig = useMemo<ProviderConfig>(
    () => ({
      hostedModel: hostedModelId
        ? { id: hostedModelId, provider: AIProvider.Hosted }
        : undefined,
      hasOpenRouterKey: Boolean(openRouterApiKey),
      hasOllamaUrl: Boolean(ollamaUrl),
      ollamaModels,
    }),
    [hostedModelId, openRouterApiKey, ollamaUrl, ollamaModels],
  );
  // Same object between renders, for effects that depend on it.
  const defaultChatModel = useMemo(
    () => resolveChatModel(storedDefaultChatModel, providerConfig),
    [storedDefaultChatModel, providerConfig],
  );
  const genFeaturesModel =
    defaultChatModel.provider === AIProvider.OpenRouter
      ? OPENROUTER_SMALL_MODEL
      : defaultChatModel;

  const effectiveModel = (choice: AIModelIdentifier | undefined) =>
    (choice && resolveModelChoice(choice, providerConfig)) ?? defaultChatModel;

  const configuredProviders = [
    AIProvider.Hosted,
    AIProvider.Ollama,
    AIProvider.OpenRouter,
  ].filter(provider =>
    resolveModelChoice({ provider, id: '' }, providerConfig),
  );

  const isProviderAvailable = (provider: AIProvider) =>
    configuredProviders.includes(provider) &&
    (provider !== AIProvider.Ollama || Boolean(ollamaModels?.length));

  // Not stored as the chosen model: it is only asked for when it is in use.
  const enableIncludedAI = async () => setHostedAI(await enableHostedAI());

  const [stdioServers, setStdioServers] = useState<MCPServer[]>([]);
  const refreshStdioServers = useCallback(async () => {
    setStdioServers(isRunningInTauri() ? await listStdioServers() : []);
  }, []);

  useEffect(() => {
    refreshStdioServers().catch(() => setStdioServers([]));
  }, [refreshStdioServers]);

  // A command to run is never read from page storage, whatever it holds.
  // Stable between renders: a change reconnects every server, and a local one
  // is a process.
  const mcpServers = useMemo(
    () => [
      ...mergeDefaultMCPServers(storedMcpServers.filter(isStored)),
      ...stdioServers,
    ],
    [storedMcpServers, stdioServers],
  );
  const setMcpServers = (servers: MCPServer[]) =>
    setStoredMcpServers(mergeDefaultMCPServers(servers.filter(isStored)));

  const context = {
    hostedAI,
    enableIncludedAI,
    openRouterZdr,
    setOpenRouterZdr,
    voiceEnabled,
    setVoiceEnabled,
    transcriptionModel,
    setTranscriptionModel,
    microphoneId,
    setMicrophoneId,
    openRouterApiKey,
    setOpenRouterApiKey,
    mcpServers,
    setMcpServers,
    refreshStdioServers,
    enableAI,
    enableAISetting,
    needsAccountForAI: guestInHostedBuild,
    setEnableAI,
    showTokenUsage,
    setShowTokenUsage,
    ollamaUrl,
    ollamaEndpoint,
    ollamaBlocked,
    ollamaStatus,
    ollamaChecking,
    setOllamaUrl,
    defaultChatModel,
    setDefaultChatModel,
    effectiveModel,
    configuredProviders,
    isProviderAvailable,
    shouldGenerateTitles,
    setShouldGenerateTitles,
    genFeaturesModel,
  };

  return (
    <AISettingsContext.Provider value={context}>
      {props.children}
    </AISettingsContext.Provider>
  );
};

/** Hook for using AI Settings */
export const useAISettings = (): AISettingsContextType => {
  return useContext(AISettingsContext);
};
