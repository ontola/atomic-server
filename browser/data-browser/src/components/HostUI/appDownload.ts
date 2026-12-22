// @wc-ignore-file
import { saveBlob } from '@tomic/resource-ui/helpers/saveBlob';

export function parseAppDownload(data: { blob?: unknown; name?: unknown }) {
  const { blob, name } = data;

  if (!(blob instanceof Blob) || blob.size > 50_000_000) {
    throw new Error('Provide a file of at most 50 MB to download');
  }

  if (
    typeof name !== 'string' ||
    name.trim().length === 0 ||
    name.length > 255
  ) {
    throw new Error('Provide a file name to download');
  }

  if (
    [...name].some(character => character < ' ' || '/\\:'.includes(character))
  ) {
    throw new Error(
      'Download file names may not contain path separators or control characters',
    );
  }

  return { blob, name };
}

export function saveAppDownload(blob: Blob, name: string) {
  saveBlob(blob, name);
}
