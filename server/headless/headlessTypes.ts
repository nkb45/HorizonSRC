export type HeadlessEngineId = 'chromium' | 'firefox' | 'webkit';

export interface HeadlessEngineInfo {
  id: HeadlessEngineId;
  label: string;
  available: boolean;
  running: boolean;
  streamingMode: 'cdp' | 'polling';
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

export type HeadlessClientCommand =
  | { type: 'navigate'; url: string }
  | { type: 'action'; action: 'back' | 'forward' | 'reload' | 'stop' }
  | { type: 'mouseMove'; x: number; y: number }
  | { type: 'mouseDown'; x: number; y: number; button?: 'left' | 'right' | 'middle'; clickCount?: number }
  | { type: 'mouseUp'; x: number; y: number; button?: 'left' | 'right' | 'middle'; clickCount?: number }
  | { type: 'click'; x: number; y: number; button?: 'left' | 'right' | 'middle'; clickCount?: number }
  | { type: 'wheel'; deltaX: number; deltaY: number; x?: number; y?: number }
  | { type: 'keyDown'; key: string }
  | { type: 'keyUp'; key: string }
  | { type: 'insertText'; text: string }
  | { type: 'resize'; width: number; height: number }
  | { type: 'setBlockMedia'; enabled: boolean }
  | { type: 'screenshot' };

export type HeadlessServerEvent =
  | { type: 'state'; tab: HeadlessTabSnapshot; cookieCount: number; blockHeavyMedia: boolean }
  | { type: 'frame'; data: string; width: number; height: number; ts: number }
  | { type: 'diagnostic'; entry: HeadlessDiagnosticEntry }
  | { type: 'error'; code: string; message: string };
