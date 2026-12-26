import { useEffect, useState } from 'react';
import { useStore } from '@tomic/react';
import { previewHtml } from './previewHtml';
import { websiteAssetUrls } from './websiteAssetUrls';
import type { WebsiteArtifact } from './websiteExport';
import { pageFile } from './websiteSource';

/** A page of a built website, ready for the `srcDoc` of a frame. */
export interface PreviewPage<T extends WebsiteArtifact = WebsiteArtifact> {
  id: number;
  html: string;
  file: string;
  artifact: T;
  /** It can be edited in place. */
  edit: boolean;
}

let made = 0;

/** The last page that is ready, which may be of an earlier `artifact`. */
export function useWebsitePreviewHtml<T extends WebsiteArtifact>(
  artifact: T,
  pagePath: string,
  edit: boolean,
) {
  const store = useStore();
  const [page, setPage] = useState<PreviewPage<T>>();
  const [error, setError] = useState<string>();
  const [attempt, setAttempt] = useState(0);
  const file = Object.hasOwn(artifact.files, pageFile(pagePath))
    ? pageFile(pagePath)
    : 'index.html';
  useEffect(() => {
    let cancelled = false;
    let revoke = () => {};
    websiteAssetUrls(store, artifact)
      .then(assets => {
        if (cancelled) return assets.revoke();
        revoke = assets.revoke;
        setPage({
          id: ++made,
          html: previewHtml(artifact, file, assets.urls, edit),
          file,
          artifact,
          edit,
        });
        setError(undefined);
      })
      .catch(cause => {
        if (cancelled) return;
        const failure = new Error(
          `Website preview assets failed: ${String(cause)}`,
          { cause },
        );
        setError(failure.message);
        store.notifyError(failure);
      });

    return () => {
      cancelled = true;
      revoke();
    };
  }, [store, artifact, file, edit, attempt]);

  return { page, error, retry: () => setAttempt(n => n + 1) };
}
