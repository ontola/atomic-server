import { useEffect, useState } from 'react';
import { createOllama } from 'ollama-ai-provider-v2';
import { wrapLanguageModel } from 'ai';
import { useAISettings } from '@components/AI/AISettingsContext';

type OllamaShowResponse = {
  parameters?: string;
  model_info?: Record<string, unknown>;
};

/**
 * The most context we ask Ollama for. Left to itself it takes 4k tokens on a
 * machine with less than 24 GiB of video memory, and silently cuts off what
 * does not fit: our instructions alone are more. Ollama advises 64k for agents;
 * a model's own maximum can be far more than the machine has memory for.
 */
export const MAX_OLLAMA_CONTEXT = 65_536;

const contextLengths = new Map<string, Promise<number>>();

/** What we run a model with: what its Modelfile says, else the model's own
 *  maximum up to {@link MAX_OLLAMA_CONTEXT}. */
export function contextLengthFromShow(data: OllamaShowResponse): number {
  const own = data.parameters?.match(/^\s*num_ctx\s+(\d+)/m);

  if (own) return parseInt(own[1], 10);

  const most = Object.entries(data.model_info ?? {}).find(
    ([key, value]) =>
      key.endsWith('.context_length') && typeof value === 'number',
  )?.[1] as number | undefined;

  return Math.min(most ?? MAX_OLLAMA_CONTEXT, MAX_OLLAMA_CONTEXT);
}

/** The one number for a model: sent with every request, shown to the person
 *  and used to decide when to compact. Asked once per model. */
function ollamaContextLength(url: string, modelId: string): Promise<number> {
  const key = `${url}:${modelId}`;
  const known = contextLengths.get(key);

  if (known) return known;

  const asked = fetch(`${url}/api/show`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ model: modelId }),
  })
    .then(async response => {
      if (!response.ok) throw new Error(`${response.status} from ${url}`);

      return contextLengthFromShow(await response.json());
    })
    .catch(() => {
      // Ask again next time.
      contextLengths.delete(key);

      return MAX_OLLAMA_CONTEXT;
    });

  contextLengths.set(key, asked);

  return asked;
}

/** A model of the Ollama at `url`, always run with the context it needs. */
export function ollamaModel(url: string, modelId: string) {
  return wrapLanguageModel({
    model: createOllama({ baseURL: `${url}/api` })(modelId),
    middleware: {
      specificationVersion: 'v3',
      transformParams: async ({ params }) => {
        const own = params.providerOptions?.ollama;

        return {
          ...params,
          providerOptions: {
            ...params.providerOptions,
            ollama: {
              ...own,
              options: {
                ...(own?.options as object | undefined),
                num_ctx: await ollamaContextLength(url, modelId),
              },
            },
          },
        };
      },
    },
  });
}

export function useOllamaModelContextLength(
  modelId: string | undefined,
): number | undefined {
  const { ollamaEndpoint: url } = useAISettings();
  const key = url && modelId ? `${url}:${modelId}` : undefined;
  const [found, setFound] = useState<{ key: string; length: number }>();

  useEffect(() => {
    if (!key || !url || !modelId) return;
    let live = true;
    void ollamaContextLength(url, modelId).then(length => {
      if (live) setFound({ key, length });
    });

    return () => {
      live = false;
    };
  }, [key, url, modelId]);

  return found && found.key === key ? found.length : undefined;
}
