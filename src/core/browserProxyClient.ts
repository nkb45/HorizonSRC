export interface BrowserProxySessionInfo {
  sessionId: string;
  expiresAt: number;
  cookieCount: number;
}

export interface BrowserNavigateResponse {
  normalizedUrl: string;
  proxySrc: string;
}

export async function createBrowserProxySession(): Promise<BrowserProxySessionInfo> {
  const res = await fetch('/api/browser/session', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
  });
  if (!res.ok) {
    throw new Error('Failed to initialize browser session.');
  }
  return (await res.json()) as BrowserProxySessionInfo;
}

export async function getBrowserSessionInfo(
  sessionId: string
): Promise<{ expiresAt: number; cookieCount: number } | null> {
  const res = await fetch(
    `/api/browser/session/info?bsid=${encodeURIComponent(sessionId)}`,
    { method: 'GET' }
  );
  if (!res.ok) return null;
  return (await res.json()) as { expiresAt: number; cookieCount: number };
}

export async function clearBrowserSessionCookies(sessionId: string): Promise<boolean> {
  const res = await fetch('/api/browser/session/clear-cookies', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ sessionId }),
  });
  return res.ok;
}

export async function requestEncryptedBrowserUrl(
  sessionId: string,
  url: string,
  tabId: string
): Promise<BrowserNavigateResponse> {
  const res = await fetch('/api/browser/navigate-url', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ sessionId, url, tabId }),
  });
  const data = (await res.json().catch(() => null)) as
    | (BrowserNavigateResponse & { error?: string })
    | null;
  if (!res.ok || !data || !data.proxySrc) {
    throw new Error(data?.error || 'Failed to prepare proxied URL.');
  }
  return {
    normalizedUrl: data.normalizedUrl,
    proxySrc: data.proxySrc,
  };
}

export interface BrowserDiagnosticsEntry {
  id: number;
  ts: string;
  kind: string;
  method: string;
  originalUrl: string;
  proxiedUrl: string;
  statusCode: number;
  contentType: string;
  durationMs: number;
  bytes: number;
  streamed: boolean;
  ok: boolean;
  errorType?: string;
}

export interface BrowserDiagnosticsSnapshot {
  stats: {
    totalRequests: number;
    failedRequests: number;
    cacheHits: number;
    activeHttpRequests: number;
    activeStreams: number;
    activeSse: number;
    activeWs: number;
    bufferedEntries: number;
  };
  entries: BrowserDiagnosticsEntry[];
}

export async function getBrowserDiagnostics(
  sessionId: string
): Promise<BrowserDiagnosticsSnapshot | null> {
  const res = await fetch(
    `/api/browser/diagnostics?bsid=${encodeURIComponent(sessionId)}`,
    { method: 'GET' }
  );
  if (!res.ok) return null;
  return (await res.json()) as BrowserDiagnosticsSnapshot;
}
