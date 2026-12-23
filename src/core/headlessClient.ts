export type HeadlessEngineId = 'chromium' | 'obscura' | 'lightpanda';
export type HeadlessRenderMode = 'dom' | 'screenshot';

export interface HeadlessEngineCapabilities {
  screenshot: boolean;
  domRendering: boolean;
  shadowDomOpen: boolean;
  shadowDomClosedDetect: boolean;
  cdpDomSnapshot: boolean;
  cdpScreencast: boolean;
  jsExecution: boolean;
  frameTree: boolean;
  cookies: boolean;
  resourceProxy: boolean;
  notes: string[];
}

export interface HeadlessRenderModeStatus {
  mode: HeadlessRenderMode;
  available: boolean;
  reason: string | null;
}

export interface HeadlessEngineInfo {
  id: HeadlessEngineId;
  label: string;
  available: boolean;
  running: boolean;
  streamingMode: 'cdp';
  unavailableReason: string | null;
  capabilities?: HeadlessEngineCapabilities;
  renderModes?: Record<HeadlessRenderMode, HeadlessRenderModeStatus>;
}

const ENGINE_STORAGE_KEY = 'horizon.headless.engine';
const RENDER_MODE_STORAGE_KEY = 'horizon.headless.renderMode';

export function getHeadlessEngineLabel(engine: string | null | undefined): string {
  if (engine === 'obscura') return 'Obscura';
  if (engine === 'lightpanda') return 'Lightpanda';
  return 'Chromium';
}

export function isScreenshotSupported(
  status: HeadlessStatusSnapshot | null | undefined,
  engine: HeadlessEngineId
): boolean {
  const info = status?.engines?.find((e) => e.id === engine);
  if (info?.capabilities) return info.capabilities.screenshot;
  if (info?.renderModes?.screenshot) {
    return info.renderModes.screenshot.available || !info.available;
  }
  return engine !== 'lightpanda';
}

export function loadSavedHeadlessEngine(): HeadlessEngineId {
  try {
    const val = window.localStorage.getItem(ENGINE_STORAGE_KEY);
    if (val === 'obscura' || val === 'chromium' || val === 'lightpanda') return val;
  } catch {
    // ignore storage errors
  }
  return 'chromium';
}

export function saveHeadlessEngine(engine: HeadlessEngineId): void {
  try {
    window.localStorage.setItem(ENGINE_STORAGE_KEY, engine);
  } catch {
    // ignore storage errors
  }
}

export function loadSavedHeadlessRenderMode(): HeadlessRenderMode {
  try {
    const val = window.localStorage.getItem(RENDER_MODE_STORAGE_KEY);
    if (val === 'dom' || val === 'screenshot') return val;
  } catch {
    // ignore storage errors
  }
  return 'dom';
}

export function saveHeadlessRenderMode(mode: HeadlessRenderMode): void {
  try {
    window.localStorage.setItem(RENDER_MODE_STORAGE_KEY, mode);
  } catch {
    // ignore storage errors
  }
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
    | 'ws'
    | 'dom_sync'
    | 'compat';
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

export type SerializedDomNode =
  | {
      k: 'el';
      id: number;
      tag: string;
      ns?: 'svg' | 'math';
      attrs?: Record<string, string>;
      children?: SerializedDomNode[];
      shadow?: SerializedDomNode[];
      val?: string;
      chk?: boolean;
      sel?: number;
      st?: number;
      sl?: number;
      canvas?: { w: number; h: number };
      iframe?: { src: string; host: string; crossOrigin: boolean; children?: SerializedDomNode[]; head?: SerializedDomNode[] };
    }
  | { k: 'tx'; id: number; v: string }
  | { k: 'cm'; id: number; v: string };

export interface DomMirrorStats {
  nodeCount: number;
  openShadowCount: number;
  closedShadowCount: number;
  iframeCount: number;
  crossOriginIframeCount: number;
  canvasCount: number;
  videoCount: number;
  initialMs?: number;
  lastDeltaMs?: number;
  deltaCount?: number;
  bytesSent?: number;
  truncated?: boolean;
  omittedNodes?: number;
  maxNodes?: number;
}

export interface DomMirrorSnapshot {
  version: number;
  url: string;
  title: string;
  baseUrl: string;
  doctype: string;
  htmlAttrs: Record<string, string>;
  head: SerializedDomNode[];
  body: SerializedDomNode | null;
  scroll: { x: number; y: number };
  viewport: { width: number; height: number };
  activeNodeId: number | null;
  stats: DomMirrorStats;
}

export type DomDeltaOp =
  | { op: 'add'; parentId: number; inShadow?: boolean; beforeId: number | null; node: SerializedDomNode }
  | { op: 'rm'; id: number }
  | { op: 'attr'; id: number; name: string; value: string | null }
  | { op: 'tx'; id: number; v: string }
  | { op: 'prop'; id: number; val?: string; chk?: boolean; sel?: number; st?: number; sl?: number }
  | { op: 'shadow'; id: number; children: SerializedDomNode[] }
  | { op: 'scroll'; id: number | null; x: number; y: number }
  | { op: 'focus'; id: number | null };

export interface DomMirrorDelta {
  version: number;
  ops: DomDeltaOp[];
  stats: DomMirrorStats;
}

export type HeadlessServerEvent =
  | { type: 'state'; tab: HeadlessTabSnapshot; cookieCount: number; blockHeavyMedia: boolean }
  | { type: 'frame'; data: string; width: number; height: number; ts: number }
  | { type: 'dom_snapshot'; snapshot: DomMirrorSnapshot }
  | { type: 'dom_delta'; delta: DomMirrorDelta }
  | { type: 'diagnostic'; entry: HeadlessDiagnosticEntry }
  | { type: 'error'; code: string; message: string };

export class HeadlessApiError extends Error {
  code?: string;
  constructor(message: string, code?: string) {
    super(message);
    this.name = 'HeadlessApiError';
    this.code = code;
  }
}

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
    const code = typeof payload.code === 'string' ? payload.code : undefined;
    throw new HeadlessApiError(errText, code);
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

function generateCommandNonce(): string {
  const bytes = new Uint8Array(16);
  if (typeof window !== 'undefined' && window.crypto?.getRandomValues) {
    window.crypto.getRandomValues(bytes);
  } else {
    throw new Error('Secure random generator unavailable.');
  }
  let binary = '';
  for (let i = 0; i < bytes.length; i += 1) {
    binary += String.fromCharCode(bytes[i]);
  }
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
}

export type EncryptPayloadFn = (
  plaintext: string
) => Promise<{ sessionId: string; token: string } | null>;

export async function stopHeadlessEngine(
  encryptPayload: EncryptPayloadFn,
  engine?: HeadlessEngineId
): Promise<HeadlessStatusSnapshot | null> {
  const payload = JSON.stringify({
    action: 'stop_headless',
    engine: engine ?? 'all',
    ts: Date.now(),
    nonce: generateCommandNonce(),
  });
  const encrypted = await encryptPayload(payload);
  if (!encrypted) {
    throw new HeadlessApiError(
      'Encryption session is not ready yet. Please try again in a moment.',
      'SESSION_NOT_READY'
    );
  }
  const params = new URLSearchParams({
    sid: encrypted.sessionId,
    u: encrypted.token,
  });
  const res = await fetch(`/api/headless/engine/stop?${params.toString()}`, {
    method: 'GET',
    credentials: 'same-origin',
    cache: 'no-store',
    referrerPolicy: 'no-referrer',
  });
  const data = await readJson<{ status?: HeadlessStatusSnapshot }>(
    res,
    'Failed to stop Headless engine.'
  );
  return data.status ?? null;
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

export function buildHeadlessWsUrl(
  sessionId: string,
  htabId: string,
  renderMode: HeadlessRenderMode = 'screenshot'
): string {
  const proto = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
  const params = new URLSearchParams({ hsid: sessionId, htab: htabId });
  if (renderMode === 'dom') {
    params.set('mode', 'dom');
  }
  return `${proto}//${window.location.host}/headless/ws?${params.toString()}`;
}

export function getHeadlessScreenshotUrl(sessionId: string, htabId: string): string {
  const params = new URLSearchParams({
    hsid: sessionId,
    t: String(Date.now()),
  });
  return `/api/headless/tabs/${encodeURIComponent(htabId)}/screenshot?${params.toString()}`;
}
