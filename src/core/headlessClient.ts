export type HeadlessEngineId = 'chromium' | 'obscura';

export interface HeadlessEngineInfo {
  id: HeadlessEngineId;
  label: string;
  available: boolean;
  running: boolean;
  streamingMode: 'cdp';
  unavailableReason: string | null;
}

export interface HeadlessDiagnosticEntry {
  id: number;
  ts: string;
  kind:
    | 'navigation'
    | 'console'
    | 'pageerror'
    | 'requestfailed'
    | 'ssrf_blocked'
    | 'crash'
    | 'timeout'
    | 'memory'
    | 'ws';
  message: string;
  originHost?: string;
  statusCode?: number;
}

export interface HeadlessTabSnapshot {
  tabId: string;
  url: string;
  title: string;
  isLoading: boolean;
  canGoBack: boolean;
  canGoForward: boolean;
  error: string | null;
  viewport: { width: number; height: number };
  lastActivityAt: number;
}

export interface HeadlessStatusSnapshot {
  enabled: boolean;
  available: boolean;
  browserRunning: boolean;
  browserVersion: string | null;
  activeEngine: HeadlessEngineId | null;
  defaultEngine: HeadlessEngineId;
  engines: HeadlessEngineInfo[];
  unavailableReason: string | null;
  activeSessions: number;
  activeTabs: number;
  maxSessions: number;
  maxTabsPerSession: number;
  memoryRssMb: number;
  memoryLimitMb: number;
  memoryPressure: boolean;
  blockHeavyMediaDefault: boolean;
  sandboxEnabled: boolean;
}

export interface HeadlessSessionInfo {
  sessionId: string;
  engine: HeadlessEngineId;
  expiresAt: number;
  cookieCount: number;
  blockHeavyMedia: boolean;
  tabs: HeadlessTabSnapshot[];
  diagnostics: HeadlessDiagnosticEntry[];
}

export type HeadlessServerEvent =
  | { type: 'state'; tab: HeadlessTabSnapshot; cookieCount: number; blockHeavyMedia: boolean }
  | { type: 'frame'; data: string; width: number; height: number; ts: number }
  | { type: 'diagnostic'; entry: HeadlessDiagnosticEntry }
  | { type: 'error'; code: string; message: string };

async function readJson<T>(res: Response, fallbackMsg: string): Promise<T> {
  let payload: Record<string, unknown> = {};
  try {
    payload = (await res.json()) as Record<string, unknown>;
  } catch {
    // ignore non-JSON errors
  }
  if (!res.ok) {
    const errText =
      typeof payload.error === 'string' && payload.error.trim()
        ? payload.error
        : fallbackMsg;
    throw new Error(errText);
  }
  return payload as T;
}

export async function getHeadlessStatus(): Promise<HeadlessStatusSnapshot | null> {
  try {
    const res = await fetch('/api/headless/status', {
      method: 'GET',
      credentials: 'same-origin',
      cache: 'no-store',
    });
    if (!res.ok) return null;
    const data = (await res.json()) as { status?: HeadlessStatusSnapshot };
    return data.status ?? null;
  } catch {
    return null;
  }
}

export async function createHeadlessSession(options?: {
  engine?: HeadlessEngineId;
  replaceActive?: boolean;
}): Promise<HeadlessSessionInfo> {
  const res = await fetch('/api/headless/session', {
    method: 'POST',
    credentials: 'same-origin',
    cache: 'no-store',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      engine: options?.engine,
      replaceActive: Boolean(options?.replaceActive),
    }),
  });
  return readJson<HeadlessSessionInfo>(res, 'Failed to start Headless session.');
}

export async function destroyHeadlessSession(sessionId: string): Promise<void> {
  if (!sessionId) return;
  try {
    await fetch(
      `/api/headless/session?hsid=${encodeURIComponent(sessionId)}`,
      {
        method: 'DELETE',
        credentials: 'same-origin',
      }
    );
  } catch {
    // ignore cleanup failures
  }
}

export async function getHeadlessSessionInfo(
  sessionId: string
): Promise<HeadlessSessionInfo | null> {
  try {
    const res = await fetch(
      `/api/headless/session/info?hsid=${encodeURIComponent(sessionId)}`,
      {
        method: 'GET',
        credentials: 'same-origin',
        cache: 'no-store',
      }
    );
    if (!res.ok) return null;
    return (await res.json()) as HeadlessSessionInfo;
  } catch {
    return null;
  }
}

export async function clearHeadlessCookies(sessionId: string): Promise<boolean> {
  try {
    const res = await fetch('/api/headless/session/clear-cookies', {
      method: 'POST',
      credentials: 'same-origin',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ sessionId }),
    });
    return res.ok;
  } catch {
    return false;
  }
}

export async function setHeadlessBlockMedia(
  sessionId: string,
  enabled: boolean
): Promise<boolean> {
  const res = await fetch('/api/headless/session/media', {
    method: 'POST',
    credentials: 'same-origin',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ sessionId, enabled }),
  });
  const data = await readJson<{ blockHeavyMedia: boolean }>(
    res,
    'Failed to update media setting.'
  );
  return data.blockHeavyMedia;
}

export async function createHeadlessTab(
  sessionId: string,
  tabId?: string
): Promise<HeadlessTabSnapshot> {
  const res = await fetch('/api/headless/tabs', {
    method: 'POST',
    credentials: 'same-origin',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ sessionId, tabId }),
  });
  const data = await readJson<{ tab: HeadlessTabSnapshot }>(
    res,
    'Failed to create Headless tab.'
  );
  return data.tab;
}

export async function closeHeadlessTab(
  sessionId: string,
  htabId: string
): Promise<{ closed: boolean; sessionDestroyed: boolean }> {
  try {
    const res = await fetch(
      `/api/headless/tabs/${encodeURIComponent(htabId)}?hsid=${encodeURIComponent(sessionId)}`,
      {
        method: 'DELETE',
        credentials: 'same-origin',
      }
    );
    if (!res.ok) return { closed: false, sessionDestroyed: false };
    const data = (await res.json()) as { closed?: boolean; sessionDestroyed?: boolean };
    return {
      closed: Boolean(data.closed),
      sessionDestroyed: Boolean(data.sessionDestroyed),
    };
  } catch {
    return { closed: false, sessionDestroyed: false };
  }
}

export async function navigateHeadlessTab(
  sessionId: string,
  htabId: string,
  url: string
): Promise<HeadlessTabSnapshot> {
  const res = await fetch(`/api/headless/tabs/${encodeURIComponent(htabId)}/navigate`, {
    method: 'POST',
    credentials: 'same-origin',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ sessionId, url }),
  });
  const data = await readJson<{ tab: HeadlessTabSnapshot }>(
    res,
    'Failed to navigate Headless tab.'
  );
  return data.tab;
}

export async function performHeadlessAction(
  sessionId: string,
  htabId: string,
  action: 'back' | 'forward' | 'reload' | 'stop'
): Promise<HeadlessTabSnapshot> {
  const res = await fetch(`/api/headless/tabs/${encodeURIComponent(htabId)}/action`, {
    method: 'POST',
    credentials: 'same-origin',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ sessionId, action }),
  });
  const data = await readJson<{ tab: HeadlessTabSnapshot }>(
    res,
    'Headless action failed.'
  );
  return data.tab;
}

export function destroyHeadlessSessionBeacon(sessionId: string): void {
  if (!sessionId) return;
  try {
    const blob = new Blob([JSON.stringify({ sessionId })], {
      type: 'application/json',
    });
    if (typeof navigator !== 'undefined' && typeof navigator.sendBeacon === 'function') {
      navigator.sendBeacon('/api/headless/session/destroy', blob);
    }
  } catch {
    // ignore unload failures
  }
}

export function buildHeadlessWsUrl(sessionId: string, htabId: string): string {
  const proto = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
  const params = new URLSearchParams({ hsid: sessionId, htab: htabId });
  return `${proto}//${window.location.host}/headless/ws?${params.toString()}`;
}

export function getHeadlessScreenshotUrl(sessionId: string, htabId: string): string {
  const params = new URLSearchParams({
    hsid: sessionId,
    t: String(Date.now()),
  });
  return `/api/headless/tabs/${encodeURIComponent(htabId)}/screenshot?${params.toString()}`;
}
