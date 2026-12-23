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
  capabilities: HeadlessEngineCapabilities;
  renderModes: Record<HeadlessRenderMode, HeadlessRenderModeStatus>;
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

// ---------------------------------------------------------------------------
// DOM Rendering Mirror Protocol (zero site JS executes on Horizon origin)
// ---------------------------------------------------------------------------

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
  | {
      k: 'tx';
      id: number;
      v: string;
    }
  | {
      k: 'cm';
      id: number;
      v: string;
    };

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
  | { type: 'screenshot' }
  // DOM Rendering Mode commands
  | { type: 'domRequestSnapshot' }
  | {
      type: 'domClick';
      nodeId: number;
      relX?: number;
      relY?: number;
      button?: 'left' | 'right' | 'middle';
      clickCount?: number;
      shift?: boolean;
      ctrl?: boolean;
      alt?: boolean;
      meta?: boolean;
    }
  | {
      type: 'domPointer';
      eventType: 'move' | 'down' | 'up';
      nodeId: number;
      relX?: number;
      relY?: number;
      button?: 'left' | 'right' | 'middle';
    }
  | {
      type: 'domInput';
      nodeId: number;
      value?: string;
      checked?: boolean;
      selectedIndex?: number;
    }
  | {
      type: 'domKey';
      nodeId: number | null;
      eventType: 'down' | 'up';
      key: string;
      shift?: boolean;
      ctrl?: boolean;
      alt?: boolean;
      meta?: boolean;
    }
  | { type: 'domPaste'; nodeId: number | null; text: string }
  | { type: 'domScroll'; nodeId: number | null; x: number; y: number }
  | { type: 'domFocus'; nodeId: number | null };

export type HeadlessServerEvent =
  | { type: 'state'; tab: HeadlessTabSnapshot; cookieCount: number; blockHeavyMedia: boolean }
  | { type: 'frame'; data: string; width: number; height: number; ts: number }
  | { type: 'dom_snapshot'; snapshot: DomMirrorSnapshot }
  | { type: 'dom_delta'; delta: DomMirrorDelta }
  | { type: 'diagnostic'; entry: HeadlessDiagnosticEntry }
  | { type: 'error'; code: string; message: string };
