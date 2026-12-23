import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import test from 'node:test';
import { decryptUrl, encryptUrl } from '../crypto/aesGcm.ts';
import { KeyExchangeManager } from '../crypto/keyExchange.ts';

function toBase64Url(bytes: Uint8Array): string {
  return Buffer.from(bytes).toString('base64url');
}

test('ECDH P-256 + HKDF key exchange interoperates between WebCrypto and Server KeyExchangeManager', async () => {
  const manager = new KeyExchangeManager(60_000, 60_000);
  const init = manager.createServerHandshake();

  // Simulate browser WebCrypto client key generation & derivation
  const clientPair = await crypto.webcrypto.subtle.generateKey(
    { name: 'ECDH', namedCurve: 'P-256' },
    false,
    ['deriveBits']
  );
  const rawClientPub = new Uint8Array(
    await crypto.webcrypto.subtle.exportKey('raw', clientPair.publicKey)
  );

  const serverPubBytes = Buffer.from(init.serverPublicKey, 'base64url');
  const importedServerPub = await crypto.webcrypto.subtle.importKey(
    'raw',
    serverPubBytes,
    { name: 'ECDH', namedCurve: 'P-256' },
    false,
    []
  );

  const sharedBits = await crypto.webcrypto.subtle.deriveBits(
    { name: 'ECDH', public: importedServerPub },
    clientPair.privateKey,
    256
  );

  const hkdfBase = await crypto.webcrypto.subtle.importKey(
    'raw',
    sharedBits,
    'HKDF',
    false,
    ['deriveKey']
  );

  const encoder = new TextEncoder();
  const clientAesKey = await crypto.webcrypto.subtle.deriveKey(
    {
      name: 'HKDF',
      hash: 'SHA-256',
      salt: encoder.encode(init.keyId),
      info: encoder.encode('HorizonSRC-URL-AES256GCM-v1'),
    },
    hkdfBase,
    { name: 'AES-GCM', length: 256 },
    false,
    ['encrypt']
  );

  const completed = manager.completeHandshake(init.keyId, toBase64Url(rawClientPub));
  const session = manager.getSession(completed.sessionId);
  assert.ok(session, 'Session should be stored on server');

  // Encrypt with WebCrypto on client, decrypt with Node AES-256-GCM on server
  const targetUrl = 'https://example.com/search?q=horizonsrc&lang=ja';
  const iv = crypto.randomBytes(12);
  const encryptedBuf = await crypto.webcrypto.subtle.encrypt(
    {
      name: 'AES-GCM',
      iv,
      additionalData: encoder.encode(completed.sessionId),
      tagLength: 128,
    },
    clientAesKey,
    encoder.encode(targetUrl)
  );

  const wireToken = toBase64Url(Buffer.concat([iv, Buffer.from(encryptedBuf)]));
  const decrypted = decryptUrl(session.aesKey, wireToken, completed.sessionId);
  assert.equal(decrypted, targetUrl);

  // Server encrypt -> server decrypt roundtrip
  const serverToken = encryptUrl(session.aesKey, targetUrl, completed.sessionId);
  assert.equal(decryptUrl(session.aesKey, serverToken, completed.sessionId), targetUrl);

  // Wrong session ID AAD must fail authentication
  assert.throws(() => decryptUrl(session.aesKey, wireToken, 'wrong-session-id'));
});

test('Handshake is strictly single-use and rejects replay', () => {
  const manager = new KeyExchangeManager(60_000, 60_000);
  const init = manager.createServerHandshake();
  const ecdh = crypto.createECDH('prime256v1');
  ecdh.generateKeys();
  const pub = ecdh.getPublicKey(undefined, 'uncompressed').toString('base64url');

  const completed = manager.completeHandshake(init.keyId, pub);
  assert.ok(completed.sessionId);
  assert.throws(() => manager.completeHandshake(init.keyId, pub), /expired or invalid/i);
});
