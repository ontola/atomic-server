import { useEffect, useState } from 'react';
import { useStore } from '@tomic/react';
import { previewHtml } from './previewHtml';
import { websiteAssetUrls } from './websiteAssetUrls';
import type { WebsiteArtifact } from './websiteExport';
import { pageFile } from './websiteSource';

/** A page of a built website, ready for the `srcDoc` of a preview frame. */
export function useWebsitePreviewHtml(
  artifact: WebsiteArtifact,
  pagePath: string,
) {
  const store = useStore();
  const [resolved, setResolved] = useState<{ key: string; html: string }>();
  const [failure, setFailure] = useState<{ key: string; message: string }>();
  const [attempt, setAttempt] = useState(0);
  const file = Object.hasOwn(artifact.files, pageFile(pagePath))
    ? pageFile(pagePath)
    : 'index.html';
  const key = `${artifact.project} ${artifact.digest} ${file}`;
  useEffect(() => {
    let cancelled = false;
    let revoke = () => {};
    websiteAssetUrls(store, artifact)
      .then(assets => {
        if (cancelled) return assets.revoke();
        revoke = assets.revoke;
        setResolved({ key, html: previewHtml(artifact, file, assets.urls) });
        setFailure(undefined);
      })
      .catch(error => {
        if (cancelled) return;
        const cause = new Error(
          `Website preview assets failed: ${String(error)}`,
          { cause: error },
        );
        setFailure({ key, message: cause.message });
        store.notifyError(cause);
      });

    return () => {
      cancelled = true;
      revoke();
    };
  }, [store, artifact, file, key, attempt]);

  return {
    html: resolved?.key === key ? resolved.html : '',
    error: failure?.key === key ? failure.message : undefined,
    retry: () => setAttempt(n => n + 1),
  };
}
