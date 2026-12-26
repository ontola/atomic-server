import { describe, expect, it } from 'vitest';
import { AIProvider } from './aiContstants';
import {
  DEFAULT_CHAT_MODEL,
  pickSuggestedOllamaModel,
  resolveChatModel,
  resolveModelChoice,
  type ProviderConfig,
} from './resolveChatModel';

const hostedModel = { id: 'included/model', provider: AIProvider.Hosted };
const ollama = (id: string) => ({ id, provider: AIProvider.Ollama });
const installed = (...names: string[]) =>
  names.map(name => ({ name, model: name }));

const nothing: ProviderConfig = {
  hostedModel: undefined,
  hasOpenRouterKey: false,
  hasOllamaUrl: false,
  ollamaModels: undefined,
};

describe('resolveChatModel', () => {
  it('keeps the chosen included model while the account status is unknown', () => {
    expect(
      resolveChatModel(hostedModel, {
        ...nothing,
        hasOpenRouterKey: true,
        hasOllamaUrl: true,
      }),
    ).toBe(hostedModel);
  });

  it('uses Ollama when only its URL was set and the stored default is untouched', () => {
    expect(
      resolveChatModel(DEFAULT_CHAT_MODEL, {
        ...nothing,
        hostedModel,
        hasOllamaUrl: true,
        ollamaModels: installed('nomic-embed-text', 'qwen3:6b'),
      }),
    ).toEqual(ollama('qwen3:6b'));
  });

  it('keeps an unreachable Ollama instead of moving to a cloud provider', () => {
    const stored = ollama('qwen3:6b');
    expect(
      resolveChatModel(stored, {
        hostedModel,
        hasOpenRouterKey: true,
        hasOllamaUrl: true,
        ollamaModels: undefined,
      }),
    ).toBe(stored);
  });

  it('falls back to OpenRouter, then Ollama, then the included model', () => {
    const stored = ollama('gone');
    expect(
      resolveChatModel(stored, {
        ...nothing,
        hostedModel,
        hasOpenRouterKey: true,
      }),
    ).toBe(DEFAULT_CHAT_MODEL);
    expect(
      resolveChatModel(DEFAULT_CHAT_MODEL, {
        ...nothing,
        hasOllamaUrl: true,
        ollamaModels: installed('mistral'),
      }),
    ).toEqual(ollama('mistral'));
    expect(resolveChatModel(stored, { ...nothing, hostedModel })).toBe(
      hostedModel,
    );
  });

  it('returns the stored model when nothing is set up', () => {
    expect(resolveChatModel(DEFAULT_CHAT_MODEL, nothing)).toBe(
      DEFAULT_CHAT_MODEL,
    );
  });

  it('follows the current included model', () => {
    expect(
      resolveChatModel(
        { id: 'retired/model', provider: AIProvider.Hosted },
        { ...nothing, hostedModel, hasOpenRouterKey: true },
      ),
    ).toBe(hostedModel);
  });
});

describe('resolveModelChoice', () => {
  const config = { ...nothing, hasOllamaUrl: true };

  it('keeps an installed Ollama model and replaces a removed one', () => {
    const models = installed('mistral', 'qwen3:6b');
    const kept = ollama('qwen3:6b');
    expect(resolveModelChoice(kept, { ...config, ollamaModels: models })).toBe(
      kept,
    );
    expect(
      resolveModelChoice(ollama('gone'), { ...config, ollamaModels: models }),
    ).toEqual(ollama('mistral'));
  });

  it('is undefined for a provider that is not set up', () => {
    expect(resolveModelChoice(DEFAULT_CHAT_MODEL, config)).toBeUndefined();
    expect(resolveModelChoice(hostedModel, config)).toBeUndefined();
    expect(resolveModelChoice(ollama('x'), nothing)).toBeUndefined();
  });

  it('picks the default OpenRouter model for an empty id', () => {
    expect(
      resolveModelChoice(
        { id: '', provider: AIProvider.OpenRouter },
        { ...nothing, hasOpenRouterKey: true },
      ),
    ).toBe(DEFAULT_CHAT_MODEL);
  });
});

describe('pickSuggestedOllamaModel', () => {
  it('suggests an embedding model only when there is nothing else', () => {
    expect(
      pickSuggestedOllamaModel(installed('bge-m3', 'all-minilm', 'phi4')),
    ).toBe('phi4');
    expect(pickSuggestedOllamaModel(installed('mxbai-embed-large'))).toBe(
      'mxbai-embed-large',
    );
    expect(pickSuggestedOllamaModel([])).toBeUndefined();
  });

  it('prefers a model that can use tools over a better known name', () => {
    const [gemma, phi] = installed('gemma2', 'phi4');
    const plain = { ...gemma, capabilities: ['completion'] };
    const tools = { ...phi, capabilities: ['completion', 'tools'] };
    expect(pickSuggestedOllamaModel([plain, tools])).toBe('phi4');
    expect(pickSuggestedOllamaModel([phi, plain])).toBe('gemma2');
  });
});
