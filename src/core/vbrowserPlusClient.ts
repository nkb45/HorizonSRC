export interface VBrowserPlusConfig {
  enabled: boolean;
  available: boolean;
  proxyOrigin: string | null;
  mainOrigin: string | null;
  sameOrigin?: boolean;
  unavailableReason: string | null;
  tokenTtlMs: number;
}

export interface VBrowserPlusSession {
  token: string;
  frameToken: string;
  expiresAt: number;
  ttlMs: number;
  wispUrl: string;
  proxyOrigin: string;
  mainOrigin: string;
  sameOrigin?: boolean;
}

export async function getVBrowserPlusConfig(): Promise<VBrowserPlusConfig | null> {
  try {
    const res = await fetch('/api/vbrowser-plus/config', {
      method: 'GET',
      credentials: 'same-origin',
      cache: 'no-store',
      headers: { Accept: 'application/json' },
    });
    if (!res.ok) return null;
    const data = (await res.json()) as Partial<VBrowserPlusConfig> & { ok?: boolean };
    if (!data.ok) return null;
    return {
      enabled: Boolean(data.enabled),
      available: Boolean(data.available),
      proxyOrigin: typeof data.proxyOrigin === 'string' ? data.proxyOrigin : null,
      mainOrigin: typeof data.mainOrigin === 'string' ? data.mainOrigin : null,
      sameOrigin: Boolean(data.sameOrigin),
      unavailableReason: typeof data.unavailableReason === 'string' ? data.unavailableReason : null,
      tokenTtlMs: typeof data.tokenTtlMs === 'number' ? data.tokenTtlMs : 180_000,
    };
  } catch {
    return null;
  }
}

export async function createVBrowserPlusSession(): Promise<VBrowserPlusSession> {
  const res = await fetch('/api/vbrowser-plus/session', {
    method: 'POST',
    credentials: 'same-origin',
    cache: 'no-store',
    headers: { Accept: 'application/json' },
  });
  const data = (await res.json().catch(() => null)) as
    | (Partial<VBrowserPlusSession> & { ok?: boolean; error?: string })
    | null;

  if (
    !res.ok ||
    !data?.ok ||
    !data.token ||
    !data.frameToken ||
    !data.wispUrl ||
    !data.proxyOrigin
  ) {
    throw new Error(data?.error || `VBrowser+ session failed (${res.status}).`);
  }

  return {
    token: data.token,
    frameToken: data.frameToken,
    expiresAt: typeof data.expiresAt === 'number' ? data.expiresAt : Date.now() + 180_000,
    ttlMs: typeof data.ttlMs === 'number' ? data.ttlMs : 180_000,
    wispUrl: data.wispUrl,
    proxyOrigin: data.proxyOrigin,
    mainOrigin: data.mainOrigin || window.location.origin,
    sameOrigin: Boolean(data.sameOrigin),
  };
}
