import crypto from 'node:crypto';

/**
 * Generates a fresh 256-bit hex key for a single VBrowser+ runtime session.
 */
export function generateSessionCodecKeyHex(): string {
  return crypto.randomBytes(32).toString('hex');
}

/**
 * Builds self-contained, closure-free ChaCha20-SIV codec function source strings.
 *
 * Scramjet Controller serializes `codec.encode` and `codec.decode` via `.toString()`
 * and injects them into iframes and Web Workers. Embedding the per-session 256-bit key
 * and ChaCha20 routine directly inside each function avoids closures and requires no
 * `'unsafe-eval'` CSP directive.
 */
export function buildSelfContainedCodecFunctionsSource(keyHex: string): {
  encodeSource: string;
  decodeSource: string;
} {
  if (!/^[0-9a-f]{64}$/i.test(keyHex)) {
    throw new Error('Codec key must be a 64-character hex string (256-bit)');
  }
  const normalizedKey = keyHex.toLowerCase();

  // Shared ChaCha20 block + synthetic nonce helper inserted inside each standalone function
  const chachaCore = `
    var K = new Uint32Array(8);
    var kh = ${JSON.stringify(normalizedKey)};
    for (var ki = 0; ki < 8; ki++) {
      K[ki] =
        parseInt(kh.slice(ki * 8, ki * 8 + 2), 16) |
        (parseInt(kh.slice(ki * 8 + 2, ki * 8 + 4), 16) << 8) |
        (parseInt(kh.slice(ki * 8 + 4, ki * 8 + 6), 16) << 16) |
        (parseInt(kh.slice(ki * 8 + 6, ki * 8 + 8), 16) << 24);
    }
    var rotl = function (v, n) { return ((v << n) | (v >>> (32 - n))) >>> 0; };
    var chachaBlock = function (counter, nonceBytes) {
      var s = new Uint32Array(16);
      s[0] = 0x61707865; s[1] = 0x3320646e; s[2] = 0x79622d32; s[3] = 0x6b206574;
      for (var i = 0; i < 8; i++) s[4 + i] = K[i];
      s[12] = counter >>> 0;
      s[13] = (nonceBytes[0] | (nonceBytes[1] << 8) | (nonceBytes[2] << 16) | (nonceBytes[3] << 24)) >>> 0;
      s[14] = (nonceBytes[4] | (nonceBytes[5] << 8) | (nonceBytes[6] << 16) | (nonceBytes[7] << 24)) >>> 0;
      s[15] = (nonceBytes[8] | (nonceBytes[9] << 8) | (nonceBytes[10] << 16) | (nonceBytes[11] << 24)) >>> 0;
      var w = new Uint32Array(s);
      var qr = function (a, b, c, d) {
        w[a] = (w[a] + w[b]) >>> 0; w[d] = rotl(w[d] ^ w[a], 16);
        w[c] = (w[c] + w[d]) >>> 0; w[b] = rotl(w[b] ^ w[c], 12);
        w[a] = (w[a] + w[b]) >>> 0; w[d] = rotl(w[d] ^ w[a], 8);
        w[c] = (w[c] + w[d]) >>> 0; w[b] = rotl(w[b] ^ w[c], 7);
      };
      for (var r = 0; r < 10; r++) {
        qr(0, 4, 8, 12); qr(1, 5, 9, 13); qr(2, 6, 10, 14); qr(3, 7, 11, 15);
        qr(0, 5, 10, 15); qr(1, 6, 11, 12); qr(2, 7, 8, 13); qr(3, 4, 9, 14);
      }
      var out = new Uint8Array(64);
      for (var j = 0; j < 16; j++) {
        var val = (w[j] + s[j]) >>> 0;
        out[j * 4] = val & 255;
        out[j * 4 + 1] = (val >>> 8) & 255;
        out[j * 4 + 2] = (val >>> 16) & 255;
        out[j * 4 + 3] = (val >>> 24) & 255;
      }
      return out;
    };
    var deriveNonce = function (bytes) {
      var tag = new Uint8Array(12);
      var len = bytes.length;
      tag[0] = len & 255;
      tag[1] = (len >>> 8) & 255;
      tag[2] = (len >>> 16) & 255;
      tag[3] = (len >>> 24) & 255;
      var blockCtr = 0x80000000;
      for (var off = 0; off < len; off += 12) {
        for (var bi = 0; bi < 12 && off + bi < len; bi++) {
          tag[bi] ^= bytes[off + bi];
        }
        var mix = chachaBlock(blockCtr++, tag);
        for (var mi = 0; mi < 12; mi++) tag[mi] = mix[mi];
      }
      var fin = chachaBlock(0xffffffff, tag);
      return fin.slice(0, 12);
    };
  `;

  const encodeSource = `function encode(input) {
    if (!input || typeof input !== "string") return input;
    ${chachaCore}
    var pt = new TextEncoder().encode(input);
    var nonce = deriveNonce(pt);
    var out = new Uint8Array(12 + pt.length);
    out.set(nonce, 0);
    for (var off = 0; off < pt.length; off += 64) {
      var ks = chachaBlock(1 + (off >>> 6), nonce);
      for (var i = 0; i < 64 && off + i < pt.length; i++) {
        out[12 + off + i] = pt[off + i] ^ ks[i];
      }
    }
    var bin = "";
    for (var p = 0; p < out.length; p++) bin += String.fromCharCode(out[p]);
    return btoa(bin).replace(/\\+/g, "-").replace(/\\//g, "_").replace(/=+$/, "");
  }`;

  const decodeSource = `function decode(input) {
    if (!input || typeof input !== "string") return input;
    if (!/^[A-Za-z0-9_-]+$/.test(input)) return input;
    var b64 = input.replace(/-/g, "+").replace(/_/g, "/");
    var pad = b64.length % 4;
    if (pad === 1) return input;
    if (pad) b64 += "====".slice(pad);
    var rawStr;
    try { rawStr = atob(b64); } catch (e) { return input; }
    if (rawStr.length < 12) return input;
    var raw = new Uint8Array(rawStr.length);
    for (var p = 0; p < rawStr.length; p++) raw[p] = rawStr.charCodeAt(p);
    ${chachaCore}
    var nonce = raw.slice(0, 12);
    var ctLen = raw.length - 12;
    var pt = new Uint8Array(ctLen);
    for (var off = 0; off < ctLen; off += 64) {
      var ks = chachaBlock(1 + (off >>> 6), nonce);
      for (var i = 0; i < 64 && off + i < ctLen; i++) {
        pt[off + i] = raw[12 + off + i] ^ ks[i];
      }
    }
    var check = deriveNonce(pt);
    var diff = 0;
    for (var ci = 0; ci < 12; ci++) diff |= nonce[ci] ^ check[ci];
    if (diff !== 0) return input;
    try { return new TextDecoder("utf-8", { fatal: true }).decode(pt); } catch (e) { return input; }
  }`;

  return { encodeSource, decodeSource };
}
