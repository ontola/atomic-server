import {
  BLOB,
  CHUNKS,
  isBlobSubject,
  localFileBytes,
  allowedLocalNetworkOrigins,
  localNetworkSafeUrl,
  onLocalNetworkChange,
  resolveDownloadUrl,
  server,
  type Resource,
} from '@tomic/lib';
import { useEffect, useState, useSyncExternalStore } from 'react';
import { useStore } from './hooks.js';

/**
 * Object URLs already made for a blob, per database, most recently used last.
 *
 * Without this every mount read the bytes out of the database again, returned
 * `undefined` until it finished, and made a brand new `blob:` URL the browser
 * had to decode from scratch, so an avatar on a page you reopen popped in late
 * every time. Kept small because this hook also serves large file previews;
 * the oldest URL is revoked when the list is full.
 */
const MAX_CACHED_URLS = 24;
const urlCache = new WeakMap<object, Map<string, string>>();

function cachedUrl(db: object | undefined, blobDid: string) {
  const entries = db ? urlCache.get(db) : undefined;
  const url = entries?.get(blobDid);

  if (url && entries) {
    // Refresh recency.
    entries.delete(blobDid);
    entries.set(blobDid, url);
  }

  return url;
}

function rememberUrl(db: object, blobDid: string, url: string) {
  let entries = urlCache.get(db);

  if (!entries) {
    entries = new Map();
    urlCache.set(db, entries);
  }

  entries.set(blobDid, url);

  if (entries.size > MAX_CACHED_URLS) {
    const [oldest] = entries.keys();
    const evicted = entries.get(oldest);
    entries.delete(oldest);

    if (evicted) URL.revokeObjectURL(evicted);
  }
}

/**
 * An object URL is a page on this origin when something navigates to it, and
 * its type is the File resource's own claim. So only types that an `<img>`,
 * `<audio>`, `<video>` or the PDF viewer renders keep their type; everything
 * else (`text/html` first of all) becomes a plain download. `image/svg+xml`
 * stays because every reader of these URLs is an `<img>` or a `fetch`, where
 * an SVG cannot run script; do not put one of these URLs in a frame, a link
 * or `window.open`.
 */
const RENDERABLE_TYPE =
  /^(?:image\/(?:png|jpeg|gif|webp|avif|svg\+xml)|(?:audio|video)\/[a-z0-9.+-]+|application\/pdf)$/;

/** The type an object URL for a file claiming `mimetype` gets. */
export function objectUrlType(mimetype: string | undefined): string {
  const type = mimetype?.split(';', 1)[0].trim().toLowerCase() ?? '';

  return RENDERABLE_TYPE.test(type) ? type : 'application/octet-stream';
}

/**
 * Returns a `blob:` object URL for the file's bytes when they are available
 * locally in the WASM clientDb (e.g. just-uploaded files, or anything cached
 * from a prior session). Waits for the local lookup before returning the
 * optional network fallback. Returns `undefined` while the lookup is pending.
 *
 * Lets the UI preview a freshly-uploaded image even before the bytes have
 * been pushed to the server, and lets it keep working while offline.
 */
export function useFileObjectUrl(
  resource: Resource,
  fallbackUrl?: string,
): string | undefined {
  const blobValue = resource.get(BLOB);
  const chunks = resource.get(CHUNKS);
  const mimetypeValue = resource.get(server.properties.mimetype);

  return useBlobObjectUrl(
    typeof blobValue === 'string' ? blobValue : undefined,
    fallbackUrl,
    typeof mimetypeValue === 'string' ? mimetypeValue : undefined,
    Array.isArray(chunks) ? chunks.map(String) : undefined,
  );
}

/**
 * {@link useFileObjectUrl} for a bare blob reference (`atomic:blob:<hash>`),
 * for places that have no File resource at hand, such as an image in a
 * document, which keeps only its URL. Pass the file's `mimetype` when it is
 * known: an SVG only renders from an object URL typed `image/svg+xml`. A file
 * that is stored in chunks is only found here with its `chunks`.
 */
export function useBlobObjectUrl(
  blobDid: string | undefined,
  networkUrl?: string,
  mimetype?: string,
  chunks?: string[],
): string | undefined {
  const store = useStore();
  // Data names this URL, nobody chose it: never let it set off the browser's
  // local network prompt. Re-renders once the person allows an origin.
  useSyncExternalStore(
    onLocalNetworkChange,
    allowedLocalNetworkOrigins,
    allowedLocalNetworkOrigins,
  );
  const fallbackUrl = localNetworkSafeUrl(
    networkUrl && resolveDownloadUrl(store, networkUrl),
    store.getServerUrl?.(),
  );
  const clientDb = store.getClientDb?.();
  // The same bytes with a different type are a different object URL.
  const cacheKey = blobDid ? `${blobDid}|${mimetype ?? ''}` : undefined;
  // The list can be a new array on every render.
  const chunkRefs = chunks?.join(' ');
  const [resolved, setResolved] = useState<{
    blobDid: string;
    clientDb: typeof clientDb;
    url?: string;
  }>();

  useEffect(() => {
    if (!blobDid || !isBlobSubject(blobDid) || !clientDb) return;

    if (cachedUrl(clientDb, cacheKey!)) return;

    let cancelled = false;

    (async () => {
      try {
        const bytes = await localFileBytes(
          clientDb,
          blobDid,
          chunkRefs?.split(' '),
        );
        if (cancelled) return;

        // The Blob's type becomes the object URL's Content-Type. Without it
        // an `<img>` can still sniff raster formats, but never SVG: browsers
        // only render SVG when the type is exactly `image/svg+xml`.
        const url = bytes
          ? URL.createObjectURL(
              new Blob(
                [bytes as BlobPart],
                mimetype ? { type: objectUrlType(mimetype) } : {},
              ),
            )
          : undefined;

        if (url) rememberUrl(clientDb, cacheKey!, url);

        setResolved({ blobDid, clientDb, url });
      } catch {
        if (!cancelled) setResolved({ blobDid, clientDb });
      }
    })();

    return () => {
      cancelled = true;
    };
  }, [blobDid, cacheKey, chunkRefs, clientDb, mimetype]);

  if (!blobDid || !isBlobSubject(blobDid) || !clientDb) return fallbackUrl;

  const known = cachedUrl(clientDb, cacheKey!);

  if (known) return known;

  // A result for the previous resource/database must never leak into this render.
  if (resolved?.blobDid !== blobDid || resolved.clientDb !== clientDb) {
    return undefined;
  }

  return resolved.url ?? fallbackUrl;
}
