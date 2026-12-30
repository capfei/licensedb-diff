export const MAX_TEXT_BYTES = 1024 * 1024;

/**
 * Decode a text file's bytes.
 * @param {ArrayBuffer} buffer
 * @returns {string|null} null when the bytes are not text, as in a PDF or Word file
 */
export function decodeText(buffer) {
  const bytes = new Uint8Array(buffer);
  if (bytes[0] === 0xff && bytes[1] === 0xfe) return new TextDecoder('utf-16le').decode(bytes);
  if (bytes[0] === 0xfe && bytes[1] === 0xff) return new TextDecoder('utf-16be').decode(bytes);
  const isPdf = String.fromCharCode(...bytes.subarray(0, 5)) === '%PDF-';
  if (isPdf || bytes.includes(0)) return null;
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch {
    // Older license files are often Latin-1.
    return new TextDecoder('windows-1252').decode(bytes);
  }
}
