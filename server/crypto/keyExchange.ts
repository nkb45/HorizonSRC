import crypto from 'node:crypto';
import { config } from '../config.ts';

const HKDF_INFO = Buffer.from('HorizonSRC-URL-AES256GCM-v1', 'utf8');
const MAX_PENDING_HANDSHAKES = 2000;
const MAX_ACTIVE_SESSIONS = 5000;

interface PendingHandshake {
  keyId: string;
  ecdh: crypto.ECDH;
  expiresAt: number;
}

export interface CryptoSession {
  sessionId: string;
  aesKey: Buffer;
  csrfSecret: string;
  createdAt: number;
  expiresAt: number;
}

export interface ServerHandshakeInit {
  keyId: string;
  serverPublicKey: string;
  expiresAt: number;
}

export interface CompletedHandshake {
  sessionId: string;
  csrfSecret: string;
  expiresAt: number;
}

export class KeyExchangeManager {
  private readonly handshakes = new Map<string, PendingHandshake>();
  private readonly sessions = new Map<string, CryptoSession>();
  private readonly handshakeTtlMs: number;
  private readonly sessionTtlMs: number;

  constructor(
    handshakeTtlMs: number = config.handshakeTtlMs,
    sessionTtlMs: number = config.sessionTtlMs
  ) {
    this.handshakeTtlMs = handshakeTtlMs;
    this.sessionTtlMs = sessionTtlMs;
  }

  private pruneExpired(now: number = Date.now()): void {
    for (const [id, item] of this.handshakes.entries()) {
      if (item.expiresAt <= now) {
        this.handshakes.delete(id);
      }
    }
    for (const [id, session] of this.sessions.entries()) {
      if (session.expiresAt <= now) {
        session.aesKey.fill(0);
        this.sessions.delete(id);
      }
    }
  }

  createServerHandshake(): ServerHandshakeInit {
    const now = Date.now();
    this.pruneExpired(now);

    if (this.handshakes.size >= MAX_PENDING_HANDSHAKES) {
      const oldestKey = this.handshakes.keys().next().value;
      if (oldestKey) this.handshakes.delete(oldestKey);
    }

    const ecdh = crypto.createECDH('prime256v1');
    ecdh.generateKeys();

    const keyId = crypto.randomBytes(16).toString('base64url');
    const serverPublicKey = ecdh.getPublicKey(undefined, 'uncompressed').toString('base64url');
    const expiresAt = now + this.handshakeTtlMs;

    this.handshakes.set(keyId, { keyId, ecdh, expiresAt });

    return {
      keyId,
      serverPublicKey,
      expiresAt,
    };
  }

  completeHandshake(keyId: string, clientPublicKeyBase64Url: string): CompletedHandshake {
    const now = Date.now();
    this.pruneExpired(now);

    if (!keyId || typeof keyId !== 'string') {
      throw new Error('Missing handshake keyId');
    }

    const pending = this.handshakes.get(keyId);
    // Single-use handshake: delete immediately on attempt
    this.handshakes.delete(keyId);

    if (!pending || pending.expiresAt <= now) {
      throw new Error('Handshake expired or invalid');
    }

    if (!clientPublicKeyBase64Url || typeof clientPublicKeyBase64Url !== 'string') {
      throw new Error('Missing client public key');
    }

    const clientPubBuf = Buffer.from(clientPublicKeyBase64Url, 'base64url');
    // Uncompressed NIST P-256 point is always 65 bytes: 0x04 || X(32) || Y(32)
    if (clientPubBuf.length !== 65 || clientPubBuf[0] !== 0x04) {
      throw new Error('Invalid ECDH P-256 public key format');
    }

    const sharedSecret = pending.ecdh.computeSecret(clientPubBuf);
    const derivedRaw = crypto.hkdfSync(
      'sha256',
      sharedSecret,
      Buffer.from(keyId, 'utf8'),
      HKDF_INFO,
      32
    );
    sharedSecret.fill(0);

    const aesKey = Buffer.from(derivedRaw);

    if (this.sessions.size >= MAX_ACTIVE_SESSIONS) {
      const oldestSid = this.sessions.keys().next().value;
      if (oldestSid) {
        const old = this.sessions.get(oldestSid);
        old?.aesKey.fill(0);
        this.sessions.delete(oldestSid);
      }
    }

    const sessionId = crypto.randomBytes(24).toString('base64url');
    const csrfSecret = crypto.randomBytes(24).toString('base64url');
    const expiresAt = now + this.sessionTtlMs;

    this.sessions.set(sessionId, {
      sessionId,
      aesKey,
      csrfSecret,
      createdAt: now,
      expiresAt,
    });

    return {
      sessionId,
      csrfSecret,
      expiresAt,
    };
  }

  getSession(sessionId: string): CryptoSession | null {
    if (!sessionId || typeof sessionId !== 'string') {
      return null;
    }
    const now = Date.now();
    const session = this.sessions.get(sessionId);
    if (!session) return null;
    if (session.expiresAt <= now) {
      session.aesKey.fill(0);
      this.sessions.delete(sessionId);
      return null;
    }
    return session;
  }

  revokeSession(sessionId: string): void {
    const session = this.sessions.get(sessionId);
    if (session) {
      session.aesKey.fill(0);
      this.sessions.delete(sessionId);
    }
  }
}

export const keyExchangeManager = new KeyExchangeManager();
