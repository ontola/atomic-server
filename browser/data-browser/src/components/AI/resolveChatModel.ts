import type { AIModelIdentifier } from '@chunks/AI/types';
import { AIProvider } from './aiContstants';
import type { OllamaModel } from './ollamaTags';

export const DEFAULT_CHAT_MODEL: AIModelIdentifier = {
  id: '~google/gemini-flash-latest',
  provider: AIProvider.OpenRouter,
};

export interface ProviderConfig {
  /** The model that comes with the atomic.place account, when there is one. */
  hostedModel: AIModelIdentifier | undefined;
  hasOpenRouterKey: boolean;
  hasOllamaUrl: boolean;
  /** The installed Ollama models, undefined while they are not known. */
  ollamaModels: OllamaModel[] | undefined;
}

const isEmbeddingModel = ({ model, details, capabilities }: OllamaModel) =>
  capabilities?.includes('embedding') ||
  /embed|bge|minilm/i.test(model) ||
  /bert/i.test(details?.family ?? '');

/**
 * A model that can chat, when there is one. Preferably one that can use tools:
 * without them the assistant can only talk, not read or change anything.
 */
export function pickSuggestedOllamaModel(
  models: OllamaModel[],
): string | undefined {
  const chatModels = models.filter(m => !isEmbeddingModel(m));
  const withTools = chatModels.filter(m => m.capabilities?.includes('tools'));
  const candidates = withTools.length > 0 ? withTools : chatModels;
  const preferred = candidates.find(
    m => /llama|qwen|mistral|gemma/i.test(m.model) && !/vision/i.test(m.model),
  );

  return (preferred ?? candidates[0] ?? models[0])?.model;
}

/**
 * The model to use for a choice, or undefined when its provider is not set up.
 * An empty id means "any model of this provider". A provider that is set up but
 * unreachable still counts: whoever chose Ollama is never moved to a cloud
 * provider behind their back.
 */
export function resolveModelChoice(
  choice: AIModelIdentifier,
  config: ProviderConfig,
): AIModelIdentifier | undefined {
  const { hostedModel, hasOpenRouterKey, hasOllamaUrl, ollamaModels } = config;

  if (choice.provider === AIProvider.Hosted) return hostedModel;

  if (choice.provider === AIProvider.OpenRouter) {
    if (!hasOpenRouterKey) return undefined;

    return choice.id ? choice : DEFAULT_CHAT_MODEL;
  }

  if (!hasOllamaUrl) return undefined;

  const id =
    !ollamaModels || ollamaModels.some(m => m.model === choice.id)
      ? choice.id
      : (pickSuggestedOllamaModel(ollamaModels) ?? choice.id);

  return id === choice.id ? choice : { ...choice, id };
}

const FALLBACK_ORDER = [
  AIProvider.OpenRouter,
  AIProvider.Ollama,
  AIProvider.Hosted,
];

/**
 * The model new chats use: the stored one, else the first provider set up.
 * A chosen hosted model stays chosen while the account status is not known, so
 * a message sent in that moment does not go to another provider.
 */
export function resolveChatModel(
  stored: AIModelIdentifier,
  config: ProviderConfig,
): AIModelIdentifier {
  if (stored.provider === AIProvider.Hosted && !config.hostedModel)
    return stored;

  const choices = [
    stored,
    ...FALLBACK_ORDER.map(provider => ({ provider, id: '' })),
  ];

  for (const choice of choices) {
    const model = resolveModelChoice(choice, config);

    if (model) return model;
  }

  return stored;
}
