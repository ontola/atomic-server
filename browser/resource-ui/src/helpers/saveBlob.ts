/**
 * Saves `blob` as a file called `name`. The bytes go out as
 * `application/octet-stream` through a download link, so the browser stores
 * them whatever type they claim, and never opens them as a page of this origin.
 */
export function saveBlob(blob: Blob, name: string): void {
  const url = URL.createObjectURL(
    blob.slice(0, blob.size, 'application/octet-stream'),
  );
  const link = document.createElement('a');
  link.href = url;
  link.download = name;
  link.click();
  setTimeout(() => URL.revokeObjectURL(url), 10_000);
}
