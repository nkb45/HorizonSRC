const HKDF_INFO = 'HorizonSRC-URL-AES256GCM-v1';

function toBase64Url(bytes: Uint8Array): string {
  let binary = '';
  for (let i = 0; i < bytes.length; i += 1) {
    binary += String.fromCharCode(bytes[i]);
  }
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
}

function fromBase64Url(str: string): Uint8Array {
  const padded = str.replace(/-/g, '+').replace(/_/g, '/') + '==='.slice((str.length + 3) % 4);
  const binary = atob(padded);
  const out = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) {
    out[i] = binary.charCodeAt(i);
  }
  return out;
}

export interface EphemeralEcdhKeyPair {
  privateKey: CryptoKey;
  publicKeyBase64Url: string;
}

export async function generateClientEcdhKeyPair(): Promise<EphemeralEcdhKeyPair> {
  if (!window.crypto?.subtle) {
    throw new Error('WebCrypto API requires a secure context (HTTPS or localhost)');
  }

  const keyPair = await window.crypto.subtle.generateKey(
    { name: 'ECDH', namedCurve: 'P-256' },
    false,
    ['deriveBits']
  );

  const rawPub = await window.crypto.subtle.exportKey('raw', keyPair.publicKey);
  return {
    privateKey: keyPair.privateKey,
    publicKeyBase64Url: toBase64Url(new Uint8Array(rawPub)),
  };
}

export async function deriveAes256GcmKey(
  clientPrivateKey: CryptoKey,
  serverPublicKeyBase64Url: string,
  keyId: string
): Promise<CryptoKey> {
  const serverPubBytes = fromBase64Url(serverPublicKeyBase64Url);
  const serverPublicKey = await window.crypto.subtle.importKey(
    'raw',
    serverPubBytes.buffer as ArrayBuffer,
    { name: 'ECDH', namedCurve: 'P-256' },
    false,
    []
  );

  const sharedBits = await window.crypto.subtle.deriveBits(
    { name: 'ECDH', public: serverPublicKey },
    clientPrivateKey,
    256
  );

  const hkdfKey = await window.crypto.subtle.importKey(
    'raw',
    sharedBits,
    'HKDF',
    false,
    ['deriveKey']
  );

  const encoder = new TextEncoder();
  return window.crypto.subtle.deriveKey(
    {
      name: 'HKDF',
      hash: 'SHA-256',
      salt: encoder.encode(keyId),
      info: encoder.encode(HKDF_INFO),
    },
    hkdfKey,
    { name: 'AES-GCM', length: 256 },
    false,
    ['encrypt']
  );
}

export async function encryptUrlWithAesGcm(
  aesKey: CryptoKey,
  plaintextUrl: string,
  sessionId: string
): Promise<string> {
  const iv = window.crypto.getRandomValues(new Uint8Array(12));
  const encoder = new TextEncoder();

  const encryptedBuf = await window.crypto.subtle.encrypt(
    {
      name: 'AES-GCM',
      iv,
      additionalData: encoder.encode(sessionId),
      tagLength: 128,
    },
    aesKey,
    encoder.encode(plaintextUrl)
  );

  const encryptedBytes = new Uint8Array(encryptedBuf);
  const combined = new Uint8Array(iv.length + encryptedBytes.length);
  combined.set(iv, 0);
  combined.set(encryptedBytes, iv.length);

  return toBase64Url(combined);
}
