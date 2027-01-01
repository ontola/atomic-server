import type { OllamaModel } from './ollamaTags';

/** A slow answer must not hold back the model list. */
const TIMEOUT_MS = 3000;

const cache = new Map<string, string[]>();

async function fetchCapabilities(
  base: string,
  { model, digest }: OllamaModel,
): Promise<string[] | undefined> {
  const key = [base, model, digest].join(' ');
  const cached = cache.get(key);

  if (cached) return cached;

  try {
    const response = await fetch(`${base.replace(/\/+$/, '')}/api/show`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ model }),
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    const capabilities = response.ok
      ? (await response.json())?.capabilities
      : undefined;

    if (!Array.isArray(capabilities)) return undefined;

    cache.set(key, capabilities);

    return capabilities;
  } catch {
    return undefined;
  }
}

/**
 * The models with what they can do. Newer Ollamas say so in the model list; for
 * older ones each model is asked for, unless there is only one to pick from.
 */
export async function withCapabilities(
  base: string,
  models: OllamaModel[],
): Promise<OllamaModel[]> {
  if (models.length < 2) return models;

  return Promise.all(
    models.map(async model =>
      Array.isArray(model.capabilities)
        ? model
        : { ...model, capabilities: await fetchCapabilities(base, model) },
    ),
  );
}
