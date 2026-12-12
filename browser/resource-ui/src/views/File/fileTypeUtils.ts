import { imageMimeTypes } from '../../helpers/filetypes.js';

export const supportedApplicationFormats = new Set([
  'application/json',
  'application/ld+json',
  'application/ad+json',
  'application/x-httpd-php',
  'application/xhtml+xml',
  'application/xml',
  'application/x-sh',
]);

export const supportedImageTypes = new Set([
  'image/png',
  'image/jpeg',
  'image/gif',
  'image/svg+xml',
  'image/webp',
  'image/avif',
]);

export const isTextFile = (mimeType: string): boolean =>
  mimeType?.startsWith('text/') || supportedApplicationFormats.has(mimeType);

export const isImageFile = (mimeType: string): boolean =>
  supportedImageTypes.has(mimeType);

export function normalizedMimeType(mimeType: string | undefined): string {
  return mimeType?.split(';', 1)[0]?.trim().toLowerCase() ?? '';
}

type FilePreviewView = 'page' | 'card' | 'thumbnail';

/** Thumbnails sit in links or buttons. Only the full page embeds the PDF viewer. */
function previewType(mimeType: string, view: FilePreviewView) {
  const type = normalizedMimeType(mimeType);

  if (isTextFile(type)) return 'text';
  if (imageMimeTypes.has(type)) return 'image';
  if (view === 'thumbnail') return null;
  if (type.startsWith('audio/')) return 'audio';
  if (type.startsWith('video/')) return 'video';
  if (view === 'page' && type === 'application/pdf') return 'pdf';

  return null;
}

export function getFilePreviewKind(
  { mimeType, bytes }: { mimeType: string; bytes: number },
  view: FilePreviewView,
  limit: number,
) {
  const kind = previewType(mimeType, view);

  return kind && bytes > limit ? 'too-large' : kind;
}
