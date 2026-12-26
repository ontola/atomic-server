// @wc-ignore-file
import type { Store } from '@tomic/lib';
import { readWebsiteAsset } from './websiteAssets';
import type { WebsiteArtifact } from './websiteExport';

/** Addresses for the pictures of a build that work in this window only. */
export async function websiteAssetUrls(
  store: Store,
  { project, assets }: Pick<WebsiteArtifact, 'project' | 'assets'>,
): Promise<{ urls: Record<string, string>; revoke(): void }> {
  const urls: Record<string, string> = {};
  const revoke = () =>
    Object.values(urls).forEach(url => URL.revokeObjectURL(url));

  try {
    for (const [path, asset] of Object.entries(assets))
      urls[path] = URL.createObjectURL(
        await readWebsiteAsset(store, project, asset),
      );
  } catch (error) {
    revoke();
    throw error;
  }

  return { urls, revoke };
}
