import { useEffect, useState } from 'react';
import { createOllama } from 'ollama-ai-provider-v2';
import { wrapLanguageModel, type LanguageModelMiddleware } from 'ai';
import { useAISettings } from '@components/AI/AISettingsContext';

type OllamaShowResponse = {
  parameters?: string;
  capabilities?: string[];
  model_info?: Record<string, unknown>;
};

/**
 * The most context we ask Ollama for. Left to itself it takes 4k tokens on a
 * machine with less than 24 GiB of video memory, and silently cuts off what
 * does not fit: our instructions alone are more. Ollama advises 64k for agents;
 * a model's own maximum can be far more than the machine has memory for.
 */
export const MAX_OLLAMA_CONTEXT = 65_536;

/**
 * The most a model writes in one answer, its thinking included. Ollama has no
 * limit of its own, and a small model can think in circles for as long as it
 * is let. Room for a big app (15k tokens of code) and the thinking before it.
 */
export const MAX_OLLAMA_ANSWER = 24_576;

/** Of a smaller context: the rest is for what it has to read. */
const MOST_ANSWER = MAX_OLLAMA_ANSWER / MAX_OLLAMA_CONTEXT;

/** What broke off within this time did not reach that limit. */
const QUICK_MS = 3 * 60_000;

interface Limits {
  num_ctx: number;
  num_predict: number;
}

interface Known {
  limits: Limits;
  /** Asking a model to think that can't is an error. */
  canThink: boolean;
}

const knownModels = new Map<string, Promise<Known>>();

/** The limit in the Modelfile, else ours. There, -1 is no limit. */
export function answerLengthFromShow(data: OllamaShowResponse): number {
  const own = data.parameters?.match(/^\s*num_predict\s+(\d+)/m);

  return own
    ? parseInt(own[1], 10)
    : Math.min(
        MAX_OLLAMA_ANSWER,
        Math.floor(contextLengthFromShow(data) * MOST_ANSWER),
      );
}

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

/** What Ollama says of a model. The limits are sent with every request; the
 *  context is also shown to the person and used to decide when to compact.
 *  Asked once per model. */
function aboutModel(url: string, modelId: string): Promise<Known> {
  const key = `${url}:${modelId}`;
  const known = knownModels.get(key);

  if (known) return known;

  const asked = fetch(`${url}/api/show`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ model: modelId }),
  })
    .then(async response => {
      if (!response.ok) throw new Error(`${response.status} from ${url}`);

      const data: OllamaShowResponse = await response.json();

      return {
        limits: {
          num_ctx: contextLengthFromShow(data),
          num_predict: answerLengthFromShow(data),
        },
        canThink: data.capabilities?.includes('thinking') ?? false,
      };
    })
    .catch(() => {
      // Ask again next time.
      knownModels.delete(key);

      return {
        limits: {
          num_ctx: MAX_OLLAMA_CONTEXT,
          num_predict: MAX_OLLAMA_ANSWER,
        },
        canThink: false,
      };
    });

  knownModels.set(key, asked);

  return asked;
}

/** How much a model reads and writes at most, in tokens. */
export async function ollamaLimits(url: string, modelId: string) {
  const { limits } = await aboutModel(url, modelId);

  return { context: limits.num_ctx, answer: limits.num_predict };
}

/**
 * What a model is told that ended its answer after only thinking. A small one
 * can write a whole app in its thoughts, and stop there: nobody sees that, and
 * the reply looked finished with nothing in it.
 */
const ONLY_THOUGHT =
  'You stopped after thinking: no answer and no tool call arrived, and your thoughts are not kept. Go on with the task now, or if it is done, say so to the user. Think briefly, and write code only in the tool call itself.';

/** What a model is told when Ollama broke off its answer. Asked the same again,
 *  it tends to write the same again. */
const brokenOff = (error: string) =>
  `Your last answer broke off and was not kept: the tool call in it could not be read (${error}). Nothing was done. Write that tool call again, whole, and close everything you open. Is it a long one? Then give the optional parts, like example rows and views, in a call of their own afterwards.`;

type StreamPart =
  Awaited<
    ReturnType<NonNullable<LanguageModelMiddleware['wrapStream']>>
  >['stream'] extends ReadableStream<infer Part>
    ? Part
    : never;

/** Calls `onError` with the error Ollama ends a stream with, which the
 *  provider package drops: the reply then looked as if it was finished. */
function fetchHearing(onError: (error: string) => void): typeof fetch {
  return async (input, init) => {
    const response = await fetch(input, init);
    if (!response.ok || !response.body) return response;

    const decoder = new TextDecoder();
    let line = '';

    const hear = (text: string) => {
      const lines = (line + text).split('\n');
      line = lines.pop() ?? '';

      for (const each of lines)
        if (each.startsWith('{"error":'))
          onError(String(JSON.parse(each).error));
    };

    return new Response(
      response.body.pipeThrough(
        new TransformStream<Uint8Array, Uint8Array>({
          transform(chunk, controller) {
            hear(decoder.decode(chunk, { stream: true }));
            controller.enqueue(chunk);
          },
          flush: () => hear('\n'),
        }),
      ),
      response,
    );
  };
}

/**
 * A model of the Ollama at `url`, always run with the context it needs.
 *
 * Ollama breaks a step off when it can't read the tool call the model wrote.
 * That step is asked for once more, saying so ({@link brokenOff}), unless it called a tool already: then the
 * reply goes on from there by itself. A second time is an error, and so is the
 * first after a long wait: it may have been cut off for its length, and would
 * be again.
 *
 * A step in which it only thought is asked for once more too, however long it
 * took, and says so ({@link ONLY_THOUGHT}). Not when its thoughts were cut off
 * for their length: the chat says so, and the person decides.
 *
 * With `think` it thinks before it answers, if it can. Building an app goes much
 * better that way. Left out it does not, for what has to be quick.
 */
export function ollamaModel(
  url: string,
  modelId: string,
  { think = false }: { think?: boolean } = {},
) {
  let error: string | undefined;
  const provider = createOllama({
    baseURL: `${url}/api`,
    fetch: fetchHearing(message => {
      error = message;
    }),
  });

  return wrapLanguageModel({
    model: provider(modelId),
    middleware: {
      specificationVersion: 'v3',
      wrapStream: async ({ doStream, params, model }) => {
        error = undefined;
        const began = Date.now();
        const { stream, ...rest } = await doStream();
        let called = false;
        let thought = false;
        let said = false;

        const hear = (part: StreamPart) => {
          called ||= part.type === 'tool-call';
          thought ||= part.type === 'reasoning-delta';
          said ||= part.type === 'text-delta' && part.delta.trim() !== '';
        };

        const stoppedItself = (part: StreamPart) =>
          part.type === 'finish' && part.finishReason.unified !== 'length';

        const failure = () => ({
          type: 'error' as const,
          error: new Error(
            `Ollama could not read what the model wrote, or stopped halfway (${error}).`,
          ),
        });

        return {
          ...rest,
          stream: stream.pipeThrough<StreamPart>(
            new TransformStream({
              async transform(part, controller) {
                hear(part);
                const onlyThought =
                  stoppedItself(part) && thought && !said && !error;

                if (
                  part.type !== 'finish' ||
                  called ||
                  !(error || onlyThought)
                ) {
                  controller.enqueue(part);

                  return;
                }

                if (error && Date.now() - began > QUICK_MS) {
                  controller.enqueue(failure());
                  controller.enqueue(part);

                  return;
                }

                const text = error ? brokenOff(error) : ONLY_THOUGHT;
                error = undefined;
                const again = await model.doStream({
                  ...params,
                  prompt: [
                    ...params.prompt,
                    { role: 'user', content: [{ type: 'text', text }] },
                  ],
                });
                const reader = again.stream.getReader();

                for (;;) {
                  const { done, value } = await reader.read();
                  if (done) return;
                  hear(value);

                  if (value.type === 'finish' && !called) {
                    if (error) controller.enqueue(failure());
                    else if (onlyThought && !said && stoppedItself(value))
                      controller.enqueue({
                        type: 'error',
                        error: new Error(
                          'The model stopped after only thinking, twice, and gave no answer. Ask it to go on, or ask for a smaller step.',
                        ),
                      });
                  }

                  // The step has begun already.
                  if (value.type !== 'stream-start') controller.enqueue(value);
                }
              },
            }),
          ),
        };
      },
      transformParams: async ({ params }) => {
        const own = params.providerOptions?.ollama;
        const { limits, canThink } = await aboutModel(url, modelId);

        return {
          ...params,
          providerOptions: {
            ...params.providerOptions,
            ollama: {
              ...own,
              think: think && canThink,
              options: {
                ...(own?.options as object | undefined),
                ...limits,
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
    void aboutModel(url, modelId).then(({ limits }) => {
      if (live) setFound({ key, length: limits.num_ctx });
    });

    return () => {
      live = false;
    };
  }, [key, url, modelId]);

  return found && found.key === key ? found.length : undefined;
}
