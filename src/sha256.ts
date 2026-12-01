const B64URL_ALPHABET =
  "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";

function toExactArrayBuffer(data: Uint8Array): ArrayBuffer {
  if (
    data.byteOffset === 0 &&
    data.byteLength === data.buffer.byteLength &&
    data.buffer instanceof ArrayBuffer
  ) {
    return data.buffer;
  }
  return data.slice().buffer;
}

/**
 * Encodes arbitrary bytes into unpadded RFC 4648 base64url.
 */
export function bytesToBase64Url(bytes: Uint8Array): string {
  let out = "";
  for (let i = 0; i < bytes.length; i += 3) {
    const b0 = bytes[i];
    const hasB1 = i + 1 < bytes.length;
    const hasB2 = i + 2 < bytes.length;
    const b1 = hasB1 ? bytes[i + 1] : 0;
    const b2 = hasB2 ? bytes[i + 2] : 0;
    const triple = (b0 << 16) | (b1 << 8) | b2;

    out += B64URL_ALPHABET[(triple >>> 18) & 0x3f];
    out += B64URL_ALPHABET[(triple >>> 12) & 0x3f];
    if (hasB1) {
      out += B64URL_ALPHABET[(triple >>> 6) & 0x3f];
    }
    if (hasB2) {
      out += B64URL_ALPHABET[triple & 0x3f];
    }
  }
  return out;
}

/**
 * Converts a hexadecimal digest string into unpadded RFC 4648 base64url.
 */
export function hexToBase64Url(hex: string): string {
  const trimmed = hex.trim();
  if (!trimmed || trimmed.length % 2 !== 0 || !/^[0-9a-fA-F]+$/.test(trimmed)) {
    throw new Error(`Invalid hexadecimal digest: "${hex}"`);
  }
  const bytes = new Uint8Array(trimmed.length / 2);
  for (let i = 0; i < bytes.length; i++) {
    bytes[i] = parseInt(trimmed.slice(i * 2, i * 2 + 2), 16);
  }
  return bytesToBase64Url(bytes);
}

/**
 * Computes the lowercase 64-character hexadecimal SHA-256 digest of `data`
 * using the standard Web Crypto API.
 */
export async function sha256Hex(data: Uint8Array): Promise<string> {
  const digest = await globalThis.crypto.subtle.digest(
    "SHA-256",
    toExactArrayBuffer(data)
  );
  const bytes = new Uint8Array(digest);
  let hex = "";
  for (let i = 0; i < bytes.length; i++) {
    hex += bytes[i].toString(16).padStart(2, "0");
  }
  return hex;
}

/**
 * Computes the 43-character unpadded base64url SHA-256 digest of `data`
 * using the standard Web Crypto API.
 */
export async function sha256Base64Url(data: Uint8Array): Promise<string> {
  const digest = await globalThis.crypto.subtle.digest(
    "SHA-256",
    toExactArrayBuffer(data)
  );
  return bytesToBase64Url(new Uint8Array(digest));
}
