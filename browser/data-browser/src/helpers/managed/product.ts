import { serverLabel } from '../serverUrl';

/** User-facing name of the hosted product. Provisional — change here only. */
export const PRODUCT_NAME = 'atomic.place';

/**
 * What to call the provider in prose.
 *
 * The product name when this is the product's own control plane, and the bare
 * host otherwise: a self-hoster pointing at their own deployment should not
 * be told they are connecting to ours.
 */
export function providerName(url: string): string {
  const host = serverLabel(url);

  return host.toLowerCase() === PRODUCT_NAME.toLowerCase()
    ? PRODUCT_NAME
    : host;
}
