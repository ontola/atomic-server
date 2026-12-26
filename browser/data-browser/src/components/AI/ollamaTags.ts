export type OllamaModel = {
  name: string;
  model: string;
  size?: number;
  digest?: string;
  /** What the model can do, such as `tools`. Unknown on older Ollamas. */
  capabilities?: string[];
  details?: {
    format?: string;
    parent_model?: string;
    family?: string;
    parameter_size?: string;
    quantization_level?: string;
  };
};

/** Ollama's model list endpoint under `base`, also when it ends in a slash. */
export function ollamaTagsUrl(base: string): string {
  return `${base.replace(/\/+$/, '')}/api/tags`;
}

/**
 * The models in an `/api/tags` answer, or undefined when the answer is not a
 * model list (an error object, another server, a proxy page). Callers must not
 * assume `models` is there: a missing list once crashed the model picker.
 */
export function ollamaModels(data: unknown): OllamaModel[] | undefined {
  const models = (data as { models?: unknown } | null)?.models;

  if (!Array.isArray(models)) return undefined;

  return models.filter(
    (m): m is OllamaModel =>
      typeof m?.name === 'string' && typeof m?.model === 'string',
  );
}

/**
 * The origin Ollama sees in the `Origin` header, for its `OLLAMA_ORIGINS`
 * setting. Built from protocol and host because `location.origin` is `"null"`
 * for custom schemes such as the desktop app's `tauri://localhost`.
 */
export function ollamaOriginForThisApp(): string {
  return `${window.location.protocol}//${window.location.host}`;
}
