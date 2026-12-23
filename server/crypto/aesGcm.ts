import crypto from 'node:crypto';

const IV_LENGTH = 12;
const AUTH_TAG_LENGTH = 16;
const KEY_LENGTH = 32;

export function encryptUrl(aesKey: Buffer, plaintextUrl: string, sessionId: string): string {
  if (aesKey.length !== KEY_LENGTH) {
    throw new Error('AES-256-GCM key must be 32 bytes');
  }
  if (!sessionId) {
    throw new Error('Session ID is required for AAD binding');
  }

  const iv = crypto.randomBytes(IV_LENGTH);
  const cipher = crypto.createCipheriv('aes-256-gcm', aesKey, iv, {
    authTagLength: AUTH_TAG_LENGTH,
  });
  cipher.setAAD(Buffer.from(sessionId, 'utf8'));

  const ciphertext = Buffer.concat([cipher.update(plaintextUrl, 'utf8'), cipher.final()]);
  const authTag = cipher.getAuthTag();

  // Wire format matches WebCrypto AES-GCM output prefixed with 12-byte IV:
  // base64url(iv [12] || ciphertext [N] || authTag [16])
  return Buffer.concat([iv, ciphertext, authTag]).toString('base64url');
}

export function decryptUrl(aesKey: Buffer, encryptedToken: string, sessionId: string): string {
  if (aesKey.length !== KEY_LENGTH) {
    throw new Error('AES-256-GCM key must be 32 bytes');
  }
  if (!sessionId) {
    throw new Error('Session ID is required for AAD verification');
  }
  if (!encryptedToken || encryptedToken.length > 8192) {
    throw new Error('Invalid encrypted URL payload');
  }

  const raw = Buffer.from(encryptedToken, 'base64url');
  if (raw.length < IV_LENGTH + AUTH_TAG_LENGTH + 1) {
    throw new Error('Malformed encrypted URL payload');
  }

  const iv = raw.subarray(0, IV_LENGTH);
  const authTag = raw.subarray(raw.length - AUTH_TAG_LENGTH);
  const ciphertext = raw.subarray(IV_LENGTH, raw.length - AUTH_TAG_LENGTH);

  const decipher = crypto.createDecipheriv('aes-256-gcm', aesKey, iv, {
    authTagLength: AUTH_TAG_LENGTH,
  });
  decipher.setAAD(Buffer.from(sessionId, 'utf8'));
  decipher.setAuthTag(authTag);

  const plaintext = Buffer.concat([decipher.update(ciphertext), decipher.final()]);
  return plaintext.toString('utf8');
}
