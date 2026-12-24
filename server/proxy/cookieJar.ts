export interface StoredCookie {
  name: string;
  value: string;
  domain: string;
  hostOnly: boolean;
  path: string;
  secure: boolean;
  httpOnly: boolean;
  sameSite?: 'strict' | 'lax' | 'none';
  expiresAt: number | null;
  createdAt: number;
}

/**
 * Disabled cookie jar: cookies are intentionally never stored or forwarded
 * across any proxy mode for security.
 */
export class SessionCookieJar {
  setFromHeaders(
    _setCookieHeader: string | string[] | undefined,
    _responseUrl: URL,
    _now: number = Date.now()
  ): void {
    // Intentionally disabled.
  }

  getCookieHeader(_requestUrl: URL, _now: number = Date.now()): string | null {
    return null;
  }

  count(_now: number = Date.now()): number {
    return 0;
  }

  clear(): void {
    // Intentionally disabled.
  }
}
