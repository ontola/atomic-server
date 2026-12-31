// @wc-ignore-file
import {
  blobHashHex,
  localFileBytes,
  server,
  BLOB,
  CHUNKS,
  type Store,
} from '@tomic/lib';

const MAX_FILE_BYTES = 50_000_000;
const downloadPath = /^\/download\/files\/([a-f0-9]{64})$/;

/** Use the signed-in Store's File metadata, with local bytes when available. */
export async function readViewFile(
  store: Store,
  subject: string,
  assertCurrent: () => void,
  authorizeRead?: (subject: string) => Promise<void>,
  signal?: AbortSignal,
): Promise<Blob | undefined> {
  await authorizeRead?.(subject);
  assertCurrent();
  const file = await store.getResource(subject);
  assertCurrent();
  if (file.error) throw file.error;
  if (file.loading || !file.hasClasses(server.classes.file)) return undefined;
  await authorizeRead?.(file.subject);
  assertCurrent();

  const size = file.get(server.properties.filesize);

  if (typeof size === 'number' && size > MAX_FILE_BYTES) {
    throw new Error('File exceeds the 50 MB app preview limit');
  }

  const mime = file.get(server.properties.mimetype);
  const type = typeof mime === 'string' ? mime : 'application/octet-stream';
  const blob = file.get(BLOB);
  const hash = typeof blob === 'string' ? blobHashHex(blob) : undefined;

  if (hash) {
    const bytes = await localFileBytes(
      store.getClientDb(),
      blob,
      file.get(CHUNKS),
    );
    assertCurrent();

    if (bytes) {
      assertFileSize(bytes.length);

      return new Blob([bytes as BlobPart], { type });
    }
  }

  if (store.noServer) return undefined;
  const url = atomicFileDownload(
    store.getServerUrl(),
    file.get(server.properties.downloadUrl),
    hash,
  );
  if (!url) return undefined;
  const response = await fetch(url, {
    credentials: 'omit',
    redirect: 'error',
    signal,
  });

  try {
    assertCurrent();
    if (response.status === 404) return undefined;
    if (!response.ok) throw new Error('Could not read the file');
    // The download route always uses attachment. A server UI fallback can
    // return 200 too, but should never become an app's local file.
    if (!response.headers.get('content-disposition')?.startsWith('attachment'))
      return undefined;

    const reader = response.body?.getReader();
    if (!reader) return undefined;
    const chunks: BlobPart[] = [];
    let total = 0;

    try {
      while (true) {
        const { done, value } = await reader.read();
        assertCurrent();
        if (done) break;
        total += value.length;
        assertFileSize(total);
        chunks.push(value as BlobPart);
      }
    } finally {
      reader.releaseLock();
    }

    return new Blob(chunks, { type });
  } finally {
    // Cancel also when the session changed before acquiring a reader, or a
    // response was rejected from its headers. Otherwise a rejected preview
    // can keep downloading an unbounded body in the background.
    await response.body?.cancel().catch(() => undefined);
  }
}

/** Never fetch a URL supplied by a frame or follow a File's arbitrary URL. */
export function atomicFileDownload(
  serverUrl: string,
  metadataUrl: unknown,
  hash?: string,
): URL | undefined {
  if (!serverUrl) return undefined;
  const origin = new URL(serverUrl);
  if (origin.protocol !== 'https:' && origin.protocol !== 'http:')
    return undefined;
  if (hash && /^[a-f0-9]{64}$/.test(hash))
    return new URL(`/download/files/${hash}`, origin);
  if (typeof metadataUrl !== 'string') return undefined;
  const url = URL.parse(metadataUrl);
  if (!url || url.origin !== origin.origin || url.username || url.password)
    return undefined;
  if (!downloadPath.test(url.pathname) || url.search || url.hash)
    return undefined;

  return url;
}

export function appUploadFile(value: unknown): File {
  if (!(value instanceof File)) throw new Error('Select a file to upload');
  assertFileSize(value.size);

  return value;
}

function assertFileSize(size: number) {
  if (size > MAX_FILE_BYTES)
    throw new Error('File exceeds the 50 MB app limit');
}
