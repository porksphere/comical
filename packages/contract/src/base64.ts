/**
 * Base64 in plain JS: no `atob`, no `Buffer`, so it is the same in every engine a bridge or a host
 * runs in (one native `atob` here decodes to text, not bytes). Written for megabytes, since a page
 * image crosses a text-only bridge channel as base64: no per-character allocation either way.
 */
const ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
const INVALID = 0x80;
const CODES = /* @__PURE__ */ (() => {
  const t = new Uint8Array(64);
  for (let i = 0; i < 64; i++) t[i] = ALPHABET.charCodeAt(i);
  return t;
})();
const VALUES = /* @__PURE__ */ (() => {
  const t = new Uint8Array(256).fill(INVALID);
  for (let i = 0; i < 64; i++) t[ALPHABET.charCodeAt(i)] = i;
  return t;
})();

/**
 * Decode a base64 string to raw bytes. Padding, whitespace and any character outside the alphabet
 * are skipped, so a wrapped or unpadded body decodes too. A bridge reads a response fetched with
 * `responseType: "base64"` this way, where a UTF-8 text decode would corrupt it.
 */
export function base64ToBytes(b64: string): Uint8Array {
  const n = b64.length;
  const out = new Uint8Array(Math.ceil((n * 3) / 4));
  let o = 0;
  let i = 0;
  // Whole groups of four alphabet characters, until the first that isn't one.
  for (; i + 3 < n; i += 4) {
    const c0 = b64.charCodeAt(i);
    const c1 = b64.charCodeAt(i + 1);
    const c2 = b64.charCodeAt(i + 2);
    const c3 = b64.charCodeAt(i + 3);
    if ((c0 | c1 | c2 | c3) > 0xff) break;
    const v0 = VALUES[c0]!;
    const v1 = VALUES[c1]!;
    const v2 = VALUES[c2]!;
    const v3 = VALUES[c3]!;
    if ((v0 | v1 | v2 | v3) & INVALID) break;
    const g = (v0 << 18) | (v1 << 12) | (v2 << 6) | v3;
    out[o++] = g >> 16;
    out[o++] = (g >> 8) & 0xff;
    out[o++] = g & 0xff;
  }
  let acc = 0;
  let bits = 0;
  for (; i < n; i++) {
    const c = b64.charCodeAt(i);
    const v = c > 0xff ? INVALID : VALUES[c]!;
    if (v & INVALID) continue;
    acc = ((acc << 6) | v) & 0xffff;
    bits += 6;
    if (bits >= 8) {
      bits -= 8;
      out[o++] = (acc >> bits) & 0xff;
    }
  }
  return o === out.length ? out : out.subarray(0, o);
}

const CHUNK = 3 * 2048;

/** Encode bytes as standard, padded base64. */
export function bytesToBase64(bytes: Uint8Array): string {
  const parts: string[] = [];
  const codes = new Array<number>((CHUNK / 3) * 4);
  for (let start = 0; start < bytes.length; start += CHUNK) {
    const end = Math.min(bytes.length, start + CHUNK);
    let o = 0;
    let i = start;
    for (; i + 2 < end; i += 3) {
      const g = (bytes[i]! << 16) | (bytes[i + 1]! << 8) | bytes[i + 2]!;
      codes[o++] = CODES[g >> 18]!;
      codes[o++] = CODES[(g >> 12) & 63]!;
      codes[o++] = CODES[(g >> 6) & 63]!;
      codes[o++] = CODES[g & 63]!;
    }
    if (i < end) {
      const two = end - i === 2;
      const g = (bytes[i]! << 16) | (two ? bytes[i + 1]! << 8 : 0);
      codes[o++] = CODES[g >> 18]!;
      codes[o++] = CODES[(g >> 12) & 63]!;
      codes[o++] = two ? CODES[(g >> 6) & 63]! : 61;
      codes[o++] = 61;
    }
    parts.push(String.fromCharCode.apply(null, o === codes.length ? codes : codes.slice(0, o)));
  }
  return parts.join("");
}
