import { PRODUCT_NAME } from '@helpers/managed/product';
import { AIProvider } from './aiContstants';

/** What the UI calls a provider, everywhere. */
export function providerLabel(provider: AIProvider): string {
  if (provider === AIProvider.Hosted)
    return /* @wc-include */ `${PRODUCT_NAME} (included)`;

  return provider === AIProvider.Ollama ? 'Ollama' : 'OpenRouter';
}
