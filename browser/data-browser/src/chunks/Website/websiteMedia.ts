// @wc-ignore-file
import {
  server,
  hexToBytes,
  blobHashHex,
  blobSubjectFromDownloadUrl,
  isBlobSubject,
  resolveDownloadUrl,
  type Store,
} from '@tomic/lib';
import { optimizeWebsiteImage } from './optimizeWebsiteImage';

const MAX_SOURCE_BYTES = 50_000_000;
const BLOB = 'https://atomicdata.dev/properties/blob';

/** The bytes of an uploaded file, from this device or else its server. */
async function readBytes(
  store: Store,
  blob: unknown,
  downloadUrl: unknown,
): Promise<Uint8Array> {
  const hash =
    typeof blob === 'string' && isBlobSubject(blob)
      ? blobHashHex(blob)
      : undefined;
  const local = hash && (await store.getClientDb()?.getBlob(hexToBytes(hash)));

  if (local) {
    if (local.length > MAX_SOURCE_BYTES) throw tooLarge();

    return local;
  }

  const url =
    typeof downloadUrl === 'string' && resolveDownloadUrl(store, downloadUrl);
  if (!url || !/^https?:\/\//.test(url))
    throw new Error(
      'Selected image bytes are unavailable. Reconnect and try again.',
    );
  const response = await fetch(url, { credentials: 'omit' });
  if (!response.ok)
    throw new Error(`Could not download selected image (${response.status}).`);
  const reader = response.body?.getReader();
  if (!reader) throw new Error('Selected image download has no body.');
  const chunks: Uint8Array[] = [];
  let size = 0;

  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.length;

    if (size > MAX_SOURCE_BYTES) {
      await reader.cancel();
      throw tooLarge();
    }

    chunks.push(value);
  }

  const bytes = new Uint8Array(size);
  let offset = 0;

  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.length;
  }

  return bytes;
}

const tooLarge = () =>
  new Error('Source image exceeds the 50 MB processing limit.');

/** Export only an explicitly selected File; never follow its parent or other links. */
export async function snapshotWebsiteImage(
  store: Store,
  subject: string,
): Promise<Blob> {
  const file = await store.getResource(subject);
  if (file.error || file.loading || !file.hasClasses(server.classes.file))
    throw new Error(`Cannot read selected image: ${subject}`);

  try {
    const mime = file.get(server.properties.mimetype);
    if (typeof mime !== 'string' || !/^image\/(png|jpeg|webp|gif)$/.test(mime))
      throw new Error('Website images must be PNG, JPEG, WebP or GIF.');
    const bytes = await readBytes(
      store,
      file.get(BLOB),
      file.get(server.properties.downloadUrl),
    );

    return await optimizeWebsiteImage(
      new Blob([bytes as BlobPart], { type: mime }),
    );
  } catch (error) {
    throw new Error(
      `Image "${file.title}" (${subject}): ${error instanceof Error ? error.message : String(error)}`,
      { cause: error },
    );
  }
}

/** A picture in the text of a document: uploaded, or kept in the text itself. */
export async function snapshotDocumentImage(
  store: Store,
  src: string,
): Promise<Blob> {
  const inline =
    /^data:(?:image\/(?:png|jpeg|webp|gif));base64,([A-Za-z0-9+/=]+)$/.exec(
      src,
    );
  const blob = blobSubjectFromDownloadUrl(src);
  if (!inline && !blob)
    throw new Error(
      'A picture in the document comes from another address. Upload it to the document instead.',
    );
  if (inline && inline[1].length > 67_000_000) throw tooLarge();

  const bytes = inline
    ? Uint8Array.from(atob(inline[1]), char => char.charCodeAt(0))
    : await readBytes(store, blob, src);

  return optimizeWebsiteImage(
    new Blob([bytes as BlobPart], { type: imageType(bytes) }),
  );
}

/** The type by its first bytes: a download address does not tell. */
function imageType(bytes: Uint8Array): string {
  const start = String.fromCharCode(...bytes.slice(0, 12));
  if (start.startsWith('\x89PNG')) return 'image/png';
  if (start.startsWith('\xff\xd8\xff')) return 'image/jpeg';
  if (start.startsWith('GIF8')) return 'image/gif';
  if (/^RIFF[\s\S]{4}WEBP/.test(start)) return 'image/webp';

  throw new Error('Website images must be PNG, JPEG, WebP or GIF.');
}
