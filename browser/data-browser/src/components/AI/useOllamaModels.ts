import { effectFetch } from '@helpers/effectFetch';
import { useDeferredValue, useEffect, useState } from 'react';
import { ollamaModels, ollamaTagsUrl, type OllamaModel } from './ollamaTags';
import { withCapabilities } from './ollamaCapabilities';

export type OllamaStatus = {
  /** The installed models, undefined until Ollama answered with a list. */
  models?: OllamaModel[];
  /** Why the last check gave no list. */
  error?: 'unreachable' | 'not-ollama';
};

/**
 * The one place that asks Ollama for its models. Asks again when the window
 * gets focus: people start Ollama or pull a model in another window.
 */
export const useOllamaModels = (
  url: string | undefined,
): OllamaStatus & {
  /** A URL is configured but no check has completed for it yet. */
  checking: boolean;
} => {
  const deferredUrl = useDeferredValue(url);
  const [result, setResult] = useState<OllamaStatus & { url: string }>();

  useEffect(() => {
    if (!deferredUrl) return;

    // An unchanged answer keeps its identity, so nothing downstream reruns.
    const settle = (status: OllamaStatus) =>
      setResult(previous => {
        const next = { ...status, url: deferredUrl };

        return JSON.stringify(previous) === JSON.stringify(next)
          ? previous
          : next;
      });

    const check = () => {
      let cancelled = false;

      const cancelFetch = effectFetch(ollamaTagsUrl(deferredUrl))(
        async data => {
          // Only a model list counts: any other JSON is not an Ollama server.
          const listed = ollamaModels(data);

          if (!listed) return settle({ error: 'not-ollama' });

          // Settled in one go, so the picked model does not change halfway.
          const models = await withCapabilities(deferredUrl, listed);
          if (!cancelled) settle({ models });
        },
        // `fetch` rejects with a TypeError when nothing answered or the browser
        // blocked the answer (CORS); anything else did answer.
        e =>
          settle({
            error: e instanceof TypeError ? 'unreachable' : 'not-ollama',
          }),
      );

      return () => {
        cancelled = true;
        cancelFetch();
      };
    };

    let cancel = check();

    const recheck = () => {
      cancel();
      cancel = check();
    };

    window.addEventListener('focus', recheck);

    return () => {
      window.removeEventListener('focus', recheck);
      cancel();
    };
  }, [deferredUrl]);

  if (!url) return { checking: false };
  if (result?.url !== url) return { checking: true };

  return { models: result.models, error: result.error, checking: false };
};
