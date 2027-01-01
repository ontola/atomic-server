// @wc-ignore-file
import {
  BLOB,
  CHUNKS,
  localFileBytes,
  resolveDownloadUrl,
  server,
  type Resource,
  type Store,
} from '@tomic/lib';

/** Files above this are refused rather than parsed in the tab. */
export const MAX_FILE_BYTES = 10 * 1024 * 1024;

/**
 * The text of a File resource, read in the client. Local-first: bytes the
 * browser already holds (just uploaded, or cached) come from the WASM client
 * database; otherwise the File's `downloadURL` is fetched with the session's
 * credentials, so files on a drive that needs sign-in work too.
 */
export async function readFileResourceText(
  store: Store,
  file: Resource,
): Promise<string> {
  const size = file.get(server.properties.filesize);

  if (typeof size === 'number' && size > MAX_FILE_BYTES) {
    throw new Error(
      `The file is too large to import (${Math.round(size / 1024 / 1024)} MB, limit ${MAX_FILE_BYTES / 1024 / 1024} MB).`,
    );
  }

  const bytes = await localFileBytes(
    store.getClientDb?.(),
    file.get(BLOB),
    file.get(CHUNKS),
  );

  if (bytes) return new TextDecoder().decode(bytes);

  const url = file.get(server.properties.downloadUrl);

  if (typeof url !== 'string') {
    throw new Error('This resource has no downloadable file.');
  }

  const response = await fetch(resolveDownloadUrl(store, url), {
    credentials: 'include',
  });

  if (!response.ok) {
    throw new Error(`Could not download the file (${response.status}).`);
  }

  return response.text();
}
