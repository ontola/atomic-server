const END = 0x06054b50;
const CENTRAL = 0x02014b50;
const LOCAL = 0x04034b50;
/** Per file, so a small zip cannot unpack into gigabytes. */
const MAX_FILE_BYTES = 32 * 1024 * 1024;

/**
 * Reads the named files from a zip. Handles what plugin packages use: stored
 * and deflated entries, no encryption and no zip64. Entries that are not asked
 * for are not unpacked.
 */
export async function readZipEntries(
  bytes: Uint8Array,
  names: string[],
): Promise<Map<string, Uint8Array>> {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const found = new Map<string, Uint8Array>();
  // The end record is the last 22 bytes, plus a comment of at most 64 KiB.
  let end = bytes.length - 22;
  const first = Math.max(0, end - 0xffff);
  while (end >= first && view.getUint32(end, true) !== END) end--;
  if (end < first) throw new Error('This file is not a zip.');

  let at = view.getUint32(end + 16, true);

  for (let left = view.getUint16(end + 10, true); left > 0; left--) {
    if (view.getUint32(at, true) !== CENTRAL)
      throw new Error('This zip is damaged.');
    const flags = view.getUint16(at + 8, true);
    const method = view.getUint16(at + 10, true);
    const packed = view.getUint32(at + 20, true);
    const nameLength = view.getUint16(at + 28, true);
    const local = view.getUint32(at + 42, true);
    const name = new TextDecoder().decode(
      bytes.subarray(at + 46, at + 46 + nameLength),
    );
    at +=
      46 +
      nameLength +
      view.getUint16(at + 30, true) +
      view.getUint16(at + 32, true);

    if (!names.includes(name)) continue;
    if (found.has(name)) throw new Error(`This zip holds ${name} twice.`);
    if (flags & 1 || view.getUint32(local, true) !== LOCAL)
      throw new Error(`This zip's ${name} cannot be read.`);

    const start =
      local +
      30 +
      view.getUint16(local + 26, true) +
      view.getUint16(local + 28, true);
    const data = bytes.subarray(start, start + packed);
    if (data.length !== packed) throw new Error('This zip is damaged.');

    if (method === 0) found.set(name, data);
    else if (method === 8) found.set(name, await inflate(data, name));
    else throw new Error(`This zip's ${name} uses an unsupported compression.`);
  }

  return found;
}

async function inflate(data: Uint8Array, name: string): Promise<Uint8Array> {
  const reader = new Blob([data as Uint8Array<ArrayBuffer>])
    .stream()
    .pipeThrough(new DecompressionStream('deflate-raw'))
    .getReader();
  const chunks: Uint8Array<ArrayBuffer>[] = [];
  let size = 0;

  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.length;

    if (size > MAX_FILE_BYTES) {
      await reader.cancel();
      throw new Error(`This zip's ${name} is larger than 32 MiB.`);
    }

    chunks.push(value as Uint8Array<ArrayBuffer>);
  }

  return new Uint8Array(await new Blob(chunks).arrayBuffer());
}
