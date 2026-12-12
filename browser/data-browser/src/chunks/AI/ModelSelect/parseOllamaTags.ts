/** Minimal shape of an entry in Ollama's `/api/tags` response. */
export type OllamaModel = {
  name: string;
  model: string;
  size: number;
  details: {
    format: string;
    parent_model: string;
    family: string;
    parameter_size: string;
    quantization_level: string;
  };
};

/**
 * Returns the model list of an `/api/tags` response, or undefined when the
 * endpoint answered with something else (an error body, a proxy page, another
 * server). Callers must not cache or render an undefined result.
 */
export function parseOllamaTags(data: unknown): OllamaModel[] | undefined {
  const models = (data as { models?: unknown } | null | undefined)?.models;

  if (!Array.isArray(models)) return undefined;

  return models.filter(
    (m): m is OllamaModel =>
      typeof m === 'object' &&
      m !== null &&
      typeof m.name === 'string' &&
      typeof m.model === 'string' &&
      typeof m.details === 'object' &&
      m.details !== null,
  );
}
