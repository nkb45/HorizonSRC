import { type ChildProcess, spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { getPlatformKey, loadObscura } from 'obscura-node';
import type { Browser, BrowserContext, CDPSession, Page, Route } from 'playwright';
import { chromium } from 'playwright';
import { config } from '../config.ts';
import { logger } from '../utils/logger.ts';
import {
  DOM_MIRROR_INPAGE_SCRIPT,
  type DomResourceEntry,
  sanitizeDomDelta,
  sanitizeDomSnapshot,
  SessionDomResourceStore,
} from './domMirror.ts';
import {
  buildRenderModeStatuses,
  ENGINE_CAPABILITIES,
  probeClosedShadowRootCount,
} from './engineAdapter.ts';
import {
  sanitizeDiagnosticText,
  validateChromiumRequestUrl,
  validateHeadlessNavigationUrl,
} from './headlessGuard.ts';
import type {
  DomMirrorDelta,
  DomMirrorSnapshot,
  HeadlessClientCommand,
  HeadlessDiagnosticEntry,
  HeadlessEngineId,
  HeadlessEngineInfo,
  HeadlessSessionInfo,
  HeadlessStatusSnapshot,
  HeadlessTabSnapshot,
} from './headlessTypes.ts';

const require = createRequire(import.meta.url);

const DEFAULT_VIEWPORT = { width: 1280, height: 760 };
const MIN_VIEWPORT = { width: 360, height: 320 };
const MAX_VIEWPORT = { width: 1600, height: 1000 };
const MAX_DIAGNOSTICS_PER_SESSION = 60;
const HEAVY_RESOURCE_TYPES = new Set(['media']);
const REAPER_INTERVAL_MS = 30_000;
const MAX_TEXT_INPUT_LEN = 2000;

const ENGINE_ORDER: readonly HeadlessEngineId[] = ['chromium', 'obscura', 'lightpanda'];
const ENGINE_LABELS: Record<HeadlessEngineId, string> = {
  chromium: 'Chromium',
  obscura: 'Obscura',
  lightpanda: 'Lightpanda',
};

const KNOWN_CHROMIUM_FALLBACK_PATHS = [
  '/ms-playwright/chrome-headless-shell-linux64/chrome-headless-shell',
  '/usr/bin/chromium',
  '/usr/bin/chromium-browser',
  '/usr/bin/google-chrome',
];

const SYSTEM_FONT_DIRS = [
  '/usr/share/fonts',
  '/usr/local/share/fonts',
];

export function isValidHeadlessEngine(value: unknown): value is HeadlessEngineId {
  return value === 'chromium' || value === 'obscura' || value === 'lightpanda';
}

export class HeadlessError extends Error {
  code: string;
  statusCode: number;

  constructor(code: string, message: string, statusCode = 500) {
    super(message);
    this.name = 'HeadlessError';
    this.code = code;
    this.statusCode = statusCode;
  }
}

export interface HeadlessTabHandle {
  tabId: string;
  page: Page;
  cdp: CDPSession | null;
  history: string[];
  historyIndex: number;
  url: string;
  title: string;
  isLoading: boolean;
  error: string | null;
  viewport: { width: number; height: number };
  lastActivityAt: number;
  screencastActive: boolean;
  screencastConsumers: Set<FrameConsumer>;
  frameListener: ((params: { data: string; sessionId: number; metadata?: { deviceWidth?: number; deviceHeight?: number } }) => void) | null;
  domConsumers: Set<DomConsumer>;
  domMirrorActive: boolean;
  domBindingExposed: boolean;
  domDeltaCount: number;
  domBytesSent: number;
  domCompatNotifiedUrl: string;
  domEmitChain: Promise<void>;
  screencastFailedLogged: boolean;
}

export interface FrameConsumer {
  onFrame: (frame: { data: string; width: number; height: number; ts: number }) => void;
  onState: (tab: HeadlessTabSnapshot, cookieCount: number, blockHeavyMedia: boolean) => void;
  onDiagnostic: (entry: HeadlessDiagnosticEntry) => void;
  onError: (code: string, message: string) => void;
}

export interface DomConsumer {
  onSnapshot: (snapshot: DomMirrorSnapshot) => void;
  onDelta: (delta: DomMirrorDelta) => void;
  onState: (tab: HeadlessTabSnapshot, cookieCount: number, blockHeavyMedia: boolean) => void;
  onDiagnostic: (entry: HeadlessDiagnosticEntry) => void;
  onError: (code: string, message: string) => void;
}

interface HeadlessSession {
  sessionId: string;
  engine: HeadlessEngineId;
  context: BrowserContext;
  tabs: Map<string, HeadlessTabHandle>;
  domResources: SessionDomResourceStore;
  createdAt: number;
  lastActivityAt: number;
  expiresAt: number;
  blockHeavyMedia: boolean;
  diagnostics: HeadlessDiagnosticEntry[];
  nextDiagId: number;
  screencastUnsupportedLogged: boolean;
}

function clamp(n: number, min: number, max: number): number {
  const safe = Number.isFinite(n) ? n : min;
  return Math.min(max, Math.max(min, Math.round(safe)));
}

function withTimeout<T>(promise: Promise<T>, ms: number): Promise<void> {
  return Promise.race([
    promise.then(() => undefined, () => undefined),
    new Promise<void>((resolve) => {
      const timer = setTimeout(resolve, ms);
      if (typeof timer.unref === 'function') timer.unref();
    }),
  ]);
}

function forceKillPid(pid: number | undefined): void {
  if (!pid || !Number.isInteger(pid) || pid <= 0) return;
  try {
    process.kill(pid, 0);
    process.kill(pid, 'SIGKILL');
  } catch {
    // process already exited or inaccessible
  }
}

function resolveObscuraExecutable(): string | null {
  const overridePath = config.obscuraExecutablePath;
  if (overridePath && fs.existsSync(overridePath)) {
    return overridePath;
  }

  try {
    const pkgDir = path.dirname(require.resolve('obscura-node/package.json'));
    const binaryName = process.platform === 'win32' ? 'obscura.exe' : 'obscura';
    const candidate = path.join(pkgDir, 'dist', 'utils', 'binaries', getPlatformKey(), binaryName);
    if (fs.existsSync(candidate)) {
      return candidate;
    }
  } catch {
    // ignore resolution error
  }
  return null;
}

function isExecutableFile(filePath: string): boolean {
  try {
    const stat = fs.statSync(filePath);
    if (!stat.isFile()) return false;
    if (process.platform !== 'win32') {
      fs.accessSync(filePath, fs.constants.X_OK);
    }
    return true;
  } catch {
    return false;
  }
}

function resolveLightpandaExecutable(): string | null {
  const overridePath = config.lightpandaExecutablePath;
  if (overridePath && isExecutableFile(overridePath)) {
    return overridePath;
  }

  const binaryName = process.platform === 'win32' ? 'lightpanda.exe' : 'lightpanda';
  const pathEnv = process.env.PATH || '';
  const searchDirs = [
    ...pathEnv.split(path.delimiter).filter(Boolean),
    '/usr/local/bin',
    '/usr/bin',
  ];

  for (const dir of searchDirs) {
    const candidate = path.join(dir, binaryName);
    if (isExecutableFile(candidate)) {
      return candidate;
    }
  }
  return null;
}

async function allocateFreeLocalPort(): Promise<number> {
  return new Promise<number>((resolve, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.on('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address();
      if (!addr || typeof addr === 'string') {
        srv.close(() => reject(new Error('Failed to allocate ephemeral port for Lightpanda CDP.')));
        return;
      }
      const { port } = addr;
      srv.close((closeErr) => {
        if (closeErr) reject(closeErr);
        else resolve(port);
      });
    });
  });
}

async function waitForLocalTcpPort(
  host: string,
  port: number,
  timeoutMs: number,
  shouldAbort: () => string | null
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const abortReason = shouldAbort();
    if (abortReason) {
      throw new Error(abortReason);
    }
    const connected = await new Promise<boolean>((resolve) => {
      const socket = net.createConnection({ host, port });
      const timer = setTimeout(() => {
        socket.destroy();
        resolve(false);
      }, 400);
      if (typeof timer.unref === 'function') timer.unref();
      socket.once('connect', () => {
        clearTimeout(timer);
        socket.destroy();
        resolve(true);
      });
      socket.once('error', () => {
        clearTimeout(timer);
        socket.destroy();
        resolve(false);
      });
    });
    if (connected) return;
    await new Promise((r) => setTimeout(r, 80));
  }
  throw new Error(`Timed out waiting for Lightpanda CDP on ${host}:${port}.`);
}

const CHROMIUM_SHELL_RELATIVE_CANDIDATES = [
  path.join('chrome-headless-shell-linux64', 'chrome-headless-shell'),
  path.join('chrome-headless-shell-linux-arm64', 'chrome-headless-shell'),
  path.join('chrome-headless-shell-mac-arm64', 'chrome-headless-shell'),
  path.join('chrome-headless-shell-mac-x64', 'chrome-headless-shell'),
  path.join('chrome-headless-shell-win64', 'chrome-headless-shell.exe'),
  'chrome-headless-shell',
];

const CHROMIUM_FULL_RELATIVE_CANDIDATES = [
  path.join('chrome-linux64', 'chrome'),
  path.join('chrome-linux', 'chrome'),
  path.join('chrome-linux-arm64', 'chrome'),
  path.join('chrome-win64', 'chrome.exe'),
];

function extractRevisionNumber(dirName: string): number {
  const match = /-(\d+)$/.exec(dirName);
  return match ? Number.parseInt(match[1], 10) : 0;
}

export function resolveChromiumInPlaywrightCache(cacheDirs: readonly string[]): string | null {
  const seenDirs = new Set<string>();

  for (const rawDir of cacheDirs) {
    if (!rawDir) continue;
    const cacheDir = path.resolve(rawDir);
    if (seenDirs.has(cacheDir)) continue;
    seenDirs.add(cacheDir);

    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(cacheDir, { withFileTypes: true });
    } catch {
      continue;
    }

    const shellDirs = entries
      .filter((e) => (e.isDirectory() || e.isSymbolicLink()) && e.name.startsWith('chromium_headless_shell-'))
      .sort((a, b) => extractRevisionNumber(b.name) - extractRevisionNumber(a.name));

    for (const dir of shellDirs) {
      for (const rel of CHROMIUM_SHELL_RELATIVE_CANDIDATES) {
        const candidate = path.join(cacheDir, dir.name, rel);
        if (isExecutableFile(candidate)) {
          return candidate;
        }
      }
    }

    const fullDirs = entries
      .filter((e) => (e.isDirectory() || e.isSymbolicLink()) && e.name.startsWith('chromium-'))
      .sort((a, b) => extractRevisionNumber(b.name) - extractRevisionNumber(a.name));

    for (const dir of fullDirs) {
      for (const rel of CHROMIUM_FULL_RELATIVE_CANDIDATES) {
        const candidate = path.join(cacheDir, dir.name, rel);
        if (isExecutableFile(candidate)) {
          return candidate;
        }
      }
    }
  }

  return null;
}

function resolveEngineExecutable(engine: HeadlessEngineId): string | null {
  if (engine === 'obscura') {
    return resolveObscuraExecutable();
  }
  if (engine === 'lightpanda') {
    return resolveLightpandaExecutable();
  }

  const overridePath = config.headlessExecutablePath;
  if (overridePath && isExecutableFile(overridePath)) {
    return overridePath;
  }

  let defaultPath: string | null = null;
  try {
    defaultPath = chromium.executablePath() || null;
  } catch {
    defaultPath = null;
  }
  if (defaultPath && isExecutableFile(defaultPath)) {
    return defaultPath;
  }

  const cacheDirs: string[] = [];
  const envBrowsersPath = process.env.PLAYWRIGHT_BROWSERS_PATH?.trim();
  if (envBrowsersPath && envBrowsersPath !== '0') {
    cacheDirs.push(envBrowsersPath);
  } else if (envBrowsersPath === '0') {
    cacheDirs.push(path.join(process.cwd(), 'node_modules', 'playwright-core', '.local-browsers'));
  }
  if (defaultPath) {
    // e.g. /ms-playwright/chromium-1260/chrome-linux64/chrome -> /ms-playwright
    cacheDirs.push(path.dirname(path.dirname(path.dirname(defaultPath))));
  }
  cacheDirs.push(
    '/ms-playwright',
    path.join(os.homedir(), '.cache', 'ms-playwright'),
    '/home/node/.cache/ms-playwright',
    '/root/.cache/ms-playwright'
  );

  const cachedChromium = resolveChromiumInPlaywrightCache(cacheDirs);
  if (cachedChromium) {
    return cachedChromium;
  }

  for (const candidate of KNOWN_CHROMIUM_FALLBACK_PATHS) {
    if (isExecutableFile(candidate)) {
      return candidate;
    }
  }

  return null;
}

interface CdpProcessHandle {
  endpoint: string;
  wsEndpoint?: string;
  token?: string;
  pid: number | undefined;
  close: () => Promise<void>;
}

interface EngineSlot {
  browser: Browser | null;
  processHandle: CdpProcessHandle | null;
  browserLaunching: Promise<Browser> | null;
  closingPromise: Promise<void> | null;
  launchGeneration: number;
  browserVersion: string | null;
}

function createEmptyEngineSlot(): EngineSlot {
  return {
    browser: null,
    processHandle: null,
    browserLaunching: null,
    closingPromise: null,
    launchGeneration: 0,
    browserVersion: null,
  };
}

class HeadlessBrowserManager {
  private engines: Record<HeadlessEngineId, EngineSlot> = {
    chromium: createEmptyEngineSlot(),
    obscura: createEmptyEngineSlot(),
    lightpanda: createEmptyEngineSlot(),
  };
  private lastUnavailableReason: string | null = null;
  private sessions = new Map<string, HeadlessSession>();
  private reaperTimer: NodeJS.Timeout | null = null;
  private shuttingDown = false;

  constructor() {
    this.startReaper();
  }

  private startReaper(): void {
    if (this.reaperTimer) return;
    this.reaperTimer = setInterval(() => {
      void this.reapIdleSessions();
    }, REAPER_INTERVAL_MS);
    if (typeof this.reaperTimer.unref === 'function') {
      this.reaperTimer.unref();
    }
  }

  private getMemoryRssMb(): number {
    return Math.round(process.memoryUsage().rss / (1024 * 1024));
  }

  private isMemoryPressured(): boolean {
    return this.getMemoryRssMb() >= config.headlessMemoryLimitMb;
  }

  private countSessionsForEngine(engine: HeadlessEngineId): number {
    let count = 0;
    for (const s of this.sessions.values()) {
      if (s.engine === engine) count += 1;
    }
    return count;
  }

  getStatus(): HeadlessStatusSnapshot {
    for (const id of ENGINE_ORDER) {
      const slot = this.engines[id];
      if (slot.browser && !slot.browser.isConnected()) {
        void this.closeEngine(id);
      }
    }

    const engines: HeadlessEngineInfo[] = ENGINE_ORDER.map((id) => {
      const slot = this.engines[id];
      const execPath = resolveEngineExecutable(id);
      const engineAvailable = config.headlessEnabled && Boolean(execPath);
      const running = Boolean(slot.browser?.isConnected());
      const unavailableReason = !config.headlessEnabled
        ? 'Disabled by server configuration.'
        : !execPath
          ? `${ENGINE_LABELS[id]} binary is not installed on this server.`
          : null;
      return {
        id,
        label: ENGINE_LABELS[id],
        available: engineAvailable,
        running,
        streamingMode: 'cdp',
        unavailableReason,
        capabilities: ENGINE_CAPABILITIES[id],
        renderModes: buildRenderModeStatuses(id, engineAvailable, unavailableReason),
      };
    });

    const runningEngines = engines.filter((e) => e.running);
    const primaryRunning = runningEngines[0] ?? null;
    const isRunning = runningEngines.length > 0;
    const activeTabs = Array.from(this.sessions.values()).reduce(
      (sum, s) => sum + s.tabs.size,
      0
    );
    const anyAvailable = engines.some((e) => e.available);
    let unavailableReason: string | null = null;
    if (!config.headlessEnabled) {
      unavailableReason = 'Headless Browser is disabled by server configuration.';
    } else if (!anyAvailable) {
      unavailableReason = 'No headless browser binary is installed in this environment.';
    } else if (this.lastUnavailableReason) {
      unavailableReason = this.lastUnavailableReason;
    }

    return {
      enabled: config.headlessEnabled,
      available: anyAvailable,
      browserRunning: isRunning,
      browserVersion: primaryRunning ? this.engines[primaryRunning.id].browserVersion : null,
      activeEngine: primaryRunning ? primaryRunning.id : null,
      defaultEngine: config.headlessDefaultEngine,
      engines,
      unavailableReason,
      activeSessions: this.sessions.size,
      activeTabs,
      maxSessions: config.headlessMaxSessions,
      maxTabsPerSession: config.headlessMaxTabsPerSession,
      memoryRssMb: this.getMemoryRssMb(),
      memoryLimitMb: config.headlessMemoryLimitMb,
      memoryPressure: this.isMemoryPressured(),
      blockHeavyMediaDefault: config.headlessBlockHeavyMedia,
      sandboxEnabled: !config.headlessNoSandbox,
    };
  }

  private clearEngineSlot(engine: HeadlessEngineId): void {
    const slot = this.engines[engine];
    slot.browser = null;
    slot.processHandle = null;
    slot.browserVersion = null;
  }

  private async closeBrowserInstance(
    b: Browser | null,
    proc: CdpProcessHandle | null,
    engine: HeadlessEngineId
  ): Promise<void> {
    if (proc) {
      // Stop CDP client and child server process in parallel so a hung CDP close never blocks shutdown
      await Promise.all([
        b ? withTimeout(b.close(), 1_500) : Promise.resolve(),
        withTimeout(proc.close(), 4_000),
      ]);
      forceKillPid(proc.pid);
    } else if (b) {
      await withTimeout(b.close(), 5_000);
    }
    if (b || proc) {
      logger.info('headless.browser.closed', { engine });
    }
  }

  private async closeEngine(engine: HeadlessEngineId): Promise<void> {
    const slot = this.engines[engine];
    slot.launchGeneration += 1;

    if (slot.closingPromise) {
      await slot.closingPromise;
    }

    const b = slot.browser;
    const proc = slot.processHandle;
    if (!b && !proc && !slot.browserVersion) {
      return;
    }
    this.clearEngineSlot(engine);

    const task = this.closeBrowserInstance(b, proc, engine);
    slot.closingPromise = task;
    try {
      await task;
    } finally {
      if (slot.closingPromise === task) {
        slot.closingPromise = null;
      }
    }
  }

  private async destroySessionsForEngine(engine: HeadlessEngineId): Promise<void> {
    const slot = this.engines[engine];
    slot.launchGeneration += 1;
    const pendingLaunch = slot.browserLaunching;
    const ids = Array.from(this.sessions.entries())
      .filter(([, s]) => s.engine === engine)
      .map(([sid]) => sid);
    for (const sid of ids) {
      await this.destroySession(sid);
    }
    await this.closeEngine(engine);
    if (pendingLaunch) {
      await pendingLaunch.catch(() => {});
    }
    if (slot.browser || slot.processHandle) {
      await this.closeEngine(engine);
    }
  }

  private async destroyAllSessions(): Promise<void> {
    await Promise.all(ENGINE_ORDER.map((id) => this.destroySessionsForEngine(id)));
  }

  async stopActiveEngine(engine?: HeadlessEngineId): Promise<HeadlessStatusSnapshot> {
    if (engine && isValidHeadlessEngine(engine)) {
      await this.destroySessionsForEngine(engine);
    } else {
      await this.destroyAllSessions();
    }
    return this.getStatus();
  }

  private async launchLightpandaProcess(
    execPath: string,
    generation: number
  ): Promise<CdpProcessHandle> {
    const port =
      config.lightpandaCdpPort > 0
        ? config.lightpandaCdpPort
        : await allocateFreeLocalPort();
    const args = ['serve', '--host', '127.0.0.1', '--port', String(port)];
    if (config.lightpandaCdpMaxConnections) {
      args.push('--cdp-max-connections', String(config.lightpandaCdpMaxConnections));
    }

    const child: ChildProcess = spawn(execPath, args, {
      stdio: ['ignore', 'pipe', 'pipe'],
      detached: false,
    });

    let stderrTail = '';
    const appendOutput = (chunk: Buffer | string) => {
      const text = typeof chunk === 'string' ? chunk : chunk.toString('utf8');
      stderrTail = (stderrTail + text).slice(-2000);
    };
    child.stdout?.on('data', appendOutput);
    child.stderr?.on('data', appendOutput);

    let spawnError: Error | null = null;
    child.once('error', (err) => {
      spawnError = err;
    });

    let closed = false;
    const close = async (): Promise<void> => {
      if (closed) return;
      closed = true;
      if (child.exitCode !== null || child.signalCode !== null) return;
      await new Promise<void>((resolve) => {
        let done = false;
        let killTimer: NodeJS.Timeout | undefined;
        const finish = () => {
          if (done) return;
          done = true;
          if (killTimer) clearTimeout(killTimer);
          resolve();
        };
        child.once('exit', finish);
        try {
          child.kill('SIGTERM');
        } catch {
          finish();
          return;
        }
        killTimer = setTimeout(() => {
          forceKillPid(child.pid);
          finish();
        }, 2_000);
        if (typeof killTimer.unref === 'function') killTimer.unref();
      });
    };

    try {
      await waitForLocalTcpPort('127.0.0.1', port, 15_000, () => {
        if (generation !== this.engines.lightpanda.launchGeneration || this.shuttingDown) {
          return 'Lightpanda launch was cancelled.';
        }
        if (spawnError) {
          return `Lightpanda spawn error: ${spawnError.message}`;
        }
        if (child.exitCode !== null || child.signalCode !== null) {
          const detail = stderrTail.trim();
          return detail
            ? `Lightpanda exited prematurely (${child.exitCode ?? child.signalCode}): ${detail}`
            : `Lightpanda exited prematurely (${child.exitCode ?? child.signalCode}).`;
        }
        return null;
      });
    } catch (err) {
      await close().catch(() => {});
      forceKillPid(child.pid);
      throw err;
    }

    return {
      endpoint: `ws://127.0.0.1:${port}`,
      pid: child.pid,
      close,
    };
  }

  private async launchEngineInstance(
    engine: HeadlessEngineId,
    execPath: string,
    generation: number
  ): Promise<{ browser: Browser; proc: CdpProcessHandle | null }> {
    if (engine === 'obscura') {
      const fontDir = SYSTEM_FONT_DIRS.filter((dir) => fs.existsSync(dir));
      const obs = await loadObscura({
        stealth: config.obscuraStealth,
        fontDir,
        startupTimeoutMs: 15_000,
        env: config.obscuraExecutablePath
          ? { OBSCURA_BINARY_PATH: config.obscuraExecutablePath }
          : undefined,
      });
      if (generation !== this.engines[engine].launchGeneration || this.shuttingDown) {
        await obs.close().catch(() => {});
        throw new HeadlessError('LAUNCH_CANCELLED', 'Browser launch was cancelled.', 409);
      }
      try {
        const instance = await chromium.connectOverCDP(obs.endpoint, { timeout: 15_000 });
        return { browser: instance, proc: obs };
      } catch (err) {
        await obs.close().catch(() => {});
        throw err;
      }
    }

    if (engine === 'lightpanda') {
      const proc = await this.launchLightpandaProcess(execPath, generation);
      if (generation !== this.engines[engine].launchGeneration || this.shuttingDown) {
        await proc.close().catch(() => {});
        forceKillPid(proc.pid);
        throw new HeadlessError('LAUNCH_CANCELLED', 'Browser launch was cancelled.', 409);
      }
      try {
        const instance = await chromium.connectOverCDP(proc.endpoint, { timeout: 15_000 });
        return { browser: instance, proc };
      } catch (err) {
        await proc.close().catch(() => {});
        forceKillPid(proc.pid);
        throw err;
      }
    }

    const args: string[] = [
      '--disable-dev-shm-usage',
      '--disable-gpu',
      '--in-process-gpu',
      '--disable-software-rasterizer',
      '--disable-accelerated-2d-canvas',
      '--disable-webgl',
      '--disable-webgl2',
      '--disable-3d-apis',
      '--disable-extensions',
      '--disable-component-extensions-with-background-pages',
      '--disable-background-networking',
      '--disable-background-timer-throttling',
      '--disable-renderer-backgrounding',
      '--disable-sync',
      '--disable-component-update',
      '--disable-domain-reliability',
      '--disable-client-side-phishing-detection',
      '--disable-default-apps',
      '--disable-breakpad',
      '--disable-hang-monitor',
      '--disable-ipc-flooding-protection',
      '--disable-smooth-scrolling',
      '--disable-site-isolation-trials',
      '--metrics-recording-only',
      '--mute-audio',
      '--no-first-run',
      '--no-default-browser-check',
      '--no-pings',
      '--password-store=basic',
      '--use-mock-keychain',
      '--disk-cache-size=1',
      '--media-cache-size=1',
      '--renderer-process-limit=1',
      '--disable-features=Translate,BackForwardCache,AcceptCHFrame,MediaRouter,OptimizationHints,AutofillServerCommunication,CertificateTransparencyComponentUpdater,InterestFeedContentSuggestions,AudioServiceOutOfProcess,FedCm,Topics,IsolateOrigins,site-per-process,SpareRendererForSitePerProcess,SubresourceFilter,SafeBrowsing',
      '--js-flags=--max-old-space-size=256',
    ];
    if (config.headlessNoSandbox) {
      args.push('--no-sandbox', '--disable-setuid-sandbox');
    }

    const instance = await chromium.launch({
      executablePath: execPath,
      headless: true,
      args,
      timeout: 25_000,
    });
    return { browser: instance, proc: null };
  }

  private async ensureBrowser(engine: HeadlessEngineId): Promise<Browser> {
    if (!config.headlessEnabled) {
      throw new HeadlessError(
        'HEADLESS_DISABLED',
        'Headless Browser is disabled on this server.',
        503
      );
    }

    const execPath = resolveEngineExecutable(engine);
    if (!execPath) {
      throw new HeadlessError(
        'ENGINE_UNAVAILABLE',
        `${ENGINE_LABELS[engine]} is not installed in this environment.`,
        503
      );
    }

    const slot = this.engines[engine];

    if (slot.closingPromise) {
      await slot.closingPromise;
    }

    if (slot.browser && !slot.browser.isConnected()) {
      await this.closeEngine(engine);
    }

    if (slot.browser && slot.browser.isConnected()) {
      return slot.browser;
    }

    if (slot.browserLaunching) {
      return slot.browserLaunching;
    }

    if (this.isMemoryPressured()) {
      throw new HeadlessError(
        'MEMORY_LIMIT',
        'Server memory is currently near its safety limit. Close unused tabs or retry shortly.',
        503
      );
    }

    const myGeneration = ++slot.launchGeneration;
    const launchPromise = this.launchEngineInstance(engine, execPath, myGeneration)
      .then(async ({ browser: instance, proc }) => {
        if (myGeneration !== slot.launchGeneration || this.shuttingDown) {
          await this.closeBrowserInstance(instance, proc, engine);
          throw new HeadlessError('LAUNCH_CANCELLED', 'Browser launch was cancelled.', 409);
        }

        slot.browser = instance;
        slot.processHandle = proc;
        slot.browserVersion = instance.version();
        this.lastUnavailableReason = null;
        logger.info('headless.browser.started', {
          engine,
          version: slot.browserVersion,
          sandboxEnabled: engine === 'chromium' ? !config.headlessNoSandbox : true,
        });

        instance.on('disconnected', () => {
          logger.warn('headless.browser.disconnected', {
            engine,
            shuttingDown: this.shuttingDown,
          });
          if (slot.browser === instance) {
            const currentProc = slot.processHandle;
            this.clearEngineSlot(engine);
            if (currentProc) {
              void currentProc.close().catch(() => {});
            }
          } else if (proc) {
            void proc.close().catch(() => {});
          }
          const affected: HeadlessSession[] = [];
          for (const [sid, sess] of this.sessions.entries()) {
            if (sess.engine === engine) {
              affected.push(sess);
              this.sessions.delete(sid);
            }
          }
          for (const sess of affected) {
            for (const tab of sess.tabs.values()) {
              for (const consumer of tab.screencastConsumers) {
                consumer.onError(
                  'CHROMIUM_CRASHED',
                  `Headless ${ENGINE_LABELS[engine]} stopped unexpectedly. Reload or open a new session.`
                );
              }
              for (const consumer of tab.domConsumers) {
                consumer.onError(
                  'CHROMIUM_CRASHED',
                  `Headless ${ENGINE_LABELS[engine]} stopped unexpectedly. Reload or open a new session.`
                );
              }
            }
          }
        });

        return instance;
      })
      .catch((err) => {
        if (err instanceof HeadlessError && err.code === 'LAUNCH_CANCELLED') {
          throw err;
        }
        const msg = err instanceof Error ? err.message : `Failed to launch ${ENGINE_LABELS[engine]}`;
        this.lastUnavailableReason = sanitizeDiagnosticText(msg);
        logger.error('headless.browser.launch_failed', {
          engine,
          reason: this.lastUnavailableReason,
        });
        throw new HeadlessError(
          'CHROMIUM_LAUNCH_FAILED',
          `Could not start Headless ${ENGINE_LABELS[engine]} in this environment.`,
          503
        );
      })
      .finally(() => {
        if (slot.browserLaunching === launchPromise) {
          slot.browserLaunching = null;
        }
      });

    slot.browserLaunching = launchPromise;
    return launchPromise;
  }

  private recordDiagnostic(
    session: HeadlessSession,
    kind: HeadlessDiagnosticEntry['kind'],
    message: string,
    extra?: { originHost?: string; statusCode?: number }
  ): HeadlessDiagnosticEntry {
    const entry: HeadlessDiagnosticEntry = {
      id: session.nextDiagId++,
      ts: new Date().toISOString(),
      kind,
      message: sanitizeDiagnosticText(message),
      originHost: extra?.originHost,
      statusCode: extra?.statusCode,
    };
    session.diagnostics.push(entry);
    if (session.diagnostics.length > MAX_DIAGNOSTICS_PER_SESSION) {
      session.diagnostics.shift();
    }
    return entry;
  }

  private snapshotTab(tab: HeadlessTabHandle): HeadlessTabSnapshot {
    return {
      tabId: tab.tabId,
      url: tab.url,
      title: tab.title || (tab.url ? tab.url : 'New Tab'),
      isLoading: tab.isLoading,
      canGoBack: tab.historyIndex > 0,
      canGoForward: tab.historyIndex >= 0 && tab.historyIndex < tab.history.length - 1,
      error: tab.error,
      viewport: { ...tab.viewport },
      lastActivityAt: tab.lastActivityAt,
    };
  }

  private async emitTabState(session: HeadlessSession, tab: HeadlessTabHandle): Promise<void> {
    const snap = this.snapshotTab(tab);
    for (const consumer of tab.screencastConsumers) {
      consumer.onState(snap, 0, session.blockHeavyMedia);
    }
    for (const consumer of tab.domConsumers) {
      consumer.onState(snap, 0, session.blockHeavyMedia);
    }
  }

  private emitDiagnostic(session: HeadlessSession, tab: HeadlessTabHandle, entry: HeadlessDiagnosticEntry): void {
    for (const consumer of tab.screencastConsumers) {
      consumer.onDiagnostic(entry);
    }
    for (const consumer of tab.domConsumers) {
      consumer.onDiagnostic(entry);
    }
  }

  async createSession(
    options: { engine?: HeadlessEngineId; replaceActive?: boolean } = {}
  ): Promise<HeadlessSessionInfo> {
    if (options.engine !== undefined && !isValidHeadlessEngine(options.engine)) {
      throw new HeadlessError(
        'INVALID_ENGINE',
        'Unsupported browser engine. Use chromium, obscura, or lightpanda.',
        400
      );
    }
    const requestedEngine: HeadlessEngineId = options.engine ?? config.headlessDefaultEngine;

    if (!config.headlessEnabled) {
      throw new HeadlessError(
        'HEADLESS_DISABLED',
        'Headless Browser is disabled on this server.',
        503
      );
    }
    if (!resolveEngineExecutable(requestedEngine)) {
      throw new HeadlessError(
        'ENGINE_UNAVAILABLE',
        `${ENGINE_LABELS[requestedEngine]} is not installed on this server.`,
        503
      );
    }

    if (options.replaceActive) {
      for (const otherEngine of ENGINE_ORDER) {
        if (otherEngine !== requestedEngine) {
          await this.destroySessionsForEngine(otherEngine);
        }
      }
    }

    const slot = this.engines[requestedEngine];
    if (slot.closingPromise) {
      await slot.closingPromise;
    }
    if (slot.browser && !slot.browser.isConnected()) {
      await this.closeEngine(requestedEngine);
    }
    if (
      this.countSessionsForEngine(requestedEngine) === 0 &&
      !slot.browserLaunching &&
      (slot.browser || slot.processHandle)
    ) {
      await this.closeEngine(requestedEngine);
    }

    if (this.sessions.size >= config.headlessMaxSessions) {
      throw new HeadlessError(
        'SESSION_LIMIT',
        `Maximum concurrent Headless sessions (${config.headlessMaxSessions}) reached.`,
        429
      );
    }
    if (this.isMemoryPressured()) {
      throw new HeadlessError(
        'MEMORY_LIMIT',
        'Server memory is near its safety limit. Try again in a moment.',
        503
      );
    }

    const browser = await this.ensureBrowser(requestedEngine);
    const sessionId = crypto.randomBytes(24).toString('base64url');
    const contextOptions: Parameters<Browser['newContext']>[0] = {
      viewport: DEFAULT_VIEWPORT,
      acceptDownloads: false,
      javaScriptEnabled: true,
      ignoreHTTPSErrors: false,
      serviceWorkers: 'block',
      locale: 'ja-JP',
    };
    if (requestedEngine === 'chromium') {
      contextOptions.userAgent =
        'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
    }

    let context: BrowserContext | null = null;
    let session: HeadlessSession;
    try {
      context = await browser.newContext(contextOptions);

      const now = Date.now();
      session = {
        sessionId,
        engine: requestedEngine,
        context,
        tabs: new Map(),
        domResources: new SessionDomResourceStore(sessionId),
        createdAt: now,
        lastActivityAt: now,
        expiresAt: now + config.headlessSessionTtlMs,
        blockHeavyMedia: config.headlessBlockHeavyMedia,
        diagnostics: [],
        nextDiagId: 1,
        screencastUnsupportedLogged: false,
      };

      await context.addInitScript(() => {
        try {
          Object.defineProperty(document, 'cookie', {
            configurable: true,
            enumerable: true,
            get() {
              return '';
            },
            set() {},
          });
        } catch {
          // Ignore environments where document.cookie is non-configurable.
        }
      });

      // Enforce SSRF/DNS validation and strip Cookie headers on EVERY request made in this context
      await context.route('**/*', async (route: Route) => {
        const req = route.request();
        const rawUrl = req.url();
        const rType = req.resourceType();

        if (session.blockHeavyMedia && HEAVY_RESOURCE_TYPES.has(rType)) {
          await route.abort('blockedbyclient').catch(() => {});
          return;
        }

        const check = await validateChromiumRequestUrl(rawUrl, rType);
        if (!check.allowed) {
          const entry = this.recordDiagnostic(
            session,
            'ssrf_blocked',
            `Blocked ${rType}: ${check.reason}`,
            { originHost: check.originHost }
          );
          const firstTab = session.tabs.values().next().value;
          if (firstTab) this.emitDiagnostic(session, firstTab, entry);
          await route.abort('blockedbyclient').catch(() => {});
          return;
        }

        const rawHeaders = req.headers();
        if (rawHeaders.cookie !== undefined) {
          const sanitizedHeaders = { ...rawHeaders };
          delete sanitizedHeaders.cookie;
          await route.continue({ headers: sanitizedHeaders }).catch(() => {});
          return;
        }

        await route.continue().catch(() => {});
      });
    } catch (err) {
      if (context) {
        await context.close().catch(() => {});
      }
      if (this.countSessionsForEngine(requestedEngine) === 0) {
        await this.closeEngine(requestedEngine);
      }
      throw err;
    }

    this.sessions.set(sessionId, session);
    logger.info('headless.session.created', {
      engine: requestedEngine,
      activeSessions: this.sessions.size,
    });

    return {
      sessionId,
      engine: session.engine,
      expiresAt: session.expiresAt,
      cookieCount: 0,
      blockHeavyMedia: session.blockHeavyMedia,
      tabs: [],
      diagnostics: [],
    };
  }

  hasSession(sessionId: string): boolean {
    return this.sessions.has(sessionId);
  }

  getSession(sessionId: string): HeadlessSession | null {
    const session = this.sessions.get(sessionId);
    if (!session) return null;
    if (Date.now() > session.expiresAt) {
      void this.destroySession(sessionId);
      return null;
    }
    session.lastActivityAt = Date.now();
    session.expiresAt = Date.now() + config.headlessSessionTtlMs;
    return session;
  }

  requireSession(sessionId: string): HeadlessSession {
    const session = this.getSession(sessionId);
    if (!session) {
      throw new HeadlessError('SESSION_INVALID', 'Headless session expired or invalid.', 401);
    }
    return session;
  }

  async getSessionInfo(sessionId: string): Promise<HeadlessSessionInfo> {
    const session = this.requireSession(sessionId);
    return {
      sessionId: session.sessionId,
      engine: session.engine,
      expiresAt: session.expiresAt,
      cookieCount: 0,
      blockHeavyMedia: session.blockHeavyMedia,
      tabs: Array.from(session.tabs.values()).map((t) => this.snapshotTab(t)),
      diagnostics: session.diagnostics.slice(-30),
    };
  }

  async clearSessionCookies(sessionId: string): Promise<number> {
    const session = this.requireSession(sessionId);
    await session.context.clearCookies().catch(() => {});
    for (const tab of session.tabs.values()) {
      void this.emitTabState(session, tab);
    }
    return 0;
  }

  setSessionBlockHeavyMedia(sessionId: string, enabled: boolean): boolean {
    const session = this.requireSession(sessionId);
    session.blockHeavyMedia = Boolean(enabled);
    for (const tab of session.tabs.values()) {
      void this.emitTabState(session, tab);
    }
    return session.blockHeavyMedia;
  }

  async destroySession(sessionId: string): Promise<boolean> {
    const session = this.sessions.get(sessionId);
    if (!session) return false;
    this.sessions.delete(sessionId);

    for (const tab of session.tabs.values()) {
      await this.stopDomMirror(tab);
      await this.stopScreencast(tab);
      await withTimeout(tab.page.close({ runBeforeUnload: false }), 1_500);
    }
    session.tabs.clear();
    session.domResources.clear();
    await withTimeout(session.context.close(), 1_500);

    logger.info('headless.session.destroyed', { activeSessions: this.sessions.size });

    // Free browser RAM immediately when no sessions remain for this engine
    const slot = this.engines[session.engine];
    if (
      this.countSessionsForEngine(session.engine) === 0 &&
      (slot.browser || slot.processHandle || slot.browserLaunching)
    ) {
      await this.closeEngine(session.engine);
    }
    return true;
  }

  async createTab(sessionId: string, requestedTabId?: string): Promise<HeadlessTabSnapshot> {
    const session = this.requireSession(sessionId);
    if (requestedTabId && session.tabs.has(requestedTabId)) {
      return this.snapshotTab(session.tabs.get(requestedTabId)!);
    }
    if (session.tabs.size >= config.headlessMaxTabsPerSession) {
      throw new HeadlessError(
        'TAB_LIMIT',
        `Maximum tabs per Headless session (${config.headlessMaxTabsPerSession}) reached.`,
        429
      );
    }
    if (this.isMemoryPressured()) {
      throw new HeadlessError(
        'MEMORY_LIMIT',
        'Server memory is near its safety limit. Close a tab before opening another.',
        503
      );
    }

    const tabId = requestedTabId && /^[a-zA-Z0-9_-]{1,40}$/.test(requestedTabId)
      ? requestedTabId
      : `ht-${crypto.randomBytes(8).toString('base64url')}`;

    const page = await session.context.newPage();
    page.setDefaultTimeout(config.headlessNavTimeoutMs);
    page.setDefaultNavigationTimeout(config.headlessNavTimeoutMs);

    const handle: HeadlessTabHandle = {
      tabId,
      page,
      cdp: null,
      history: [],
      historyIndex: -1,
      url: '',
      title: 'New Tab',
      isLoading: false,
      error: null,
      viewport: { ...DEFAULT_VIEWPORT },
      lastActivityAt: Date.now(),
      screencastActive: false,
      screencastConsumers: new Set(),
      frameListener: null,
      domConsumers: new Set(),
      domMirrorActive: false,
      domBindingExposed: false,
      domDeltaCount: 0,
      domBytesSent: 0,
      domCompatNotifiedUrl: '',
      domEmitChain: Promise.resolve(),
      screencastFailedLogged: false,
    };

    page.on('framenavigated', (frame) => {
      if (frame !== page.mainFrame()) return;
      const nextUrl = frame.url();
      if (!nextUrl || nextUrl === 'about:blank') return;
      handle.url = nextUrl;
      handle.lastActivityAt = Date.now();
      if (handle.history[handle.historyIndex] !== nextUrl) {
        if (handle.historyIndex > 0 && handle.history[handle.historyIndex - 1] === nextUrl) {
          handle.historyIndex -= 1;
        } else if (
          handle.historyIndex >= 0 &&
          handle.historyIndex < handle.history.length - 1 &&
          handle.history[handle.historyIndex + 1] === nextUrl
        ) {
          handle.historyIndex += 1;
        } else {
          handle.history = handle.history.slice(0, handle.historyIndex + 1);
          handle.history.push(nextUrl);
          if (handle.history.length > 50) {
            handle.history.shift();
          } else {
            handle.historyIndex += 1;
          }
        }
      }
      void this.emitTabState(session, handle);
    });

    page.on('load', async () => {
      try {
        handle.title = (await page.title()) || handle.url || 'Untitled';
      } catch {
        // page may have closed
      }
      handle.isLoading = false;
      void this.emitTabState(session, handle);
      if (handle.domConsumers.size > 0) {
        void this.pushDomSnapshot(session, handle);
      }
    });

    page.on('console', (msg) => {
      if (msg.type() !== 'error') return;
      const entry = this.recordDiagnostic(session, 'console', msg.text());
      this.emitDiagnostic(session, handle, entry);
    });

    page.on('pageerror', (err) => {
      const entry = this.recordDiagnostic(session, 'pageerror', err.message || 'Uncaught script error');
      this.emitDiagnostic(session, handle, entry);
    });

    page.on('requestfailed', (req) => {
      const failure = req.failure();
      if (!failure || failure.errorText === 'net::ERR_ABORTED') return;
      let host: string | undefined;
      try {
        host = new URL(req.url()).host;
      } catch {
        host = undefined;
      }
      const entry = this.recordDiagnostic(
        session,
        'requestfailed',
        `${req.resourceType()} failed: ${failure.errorText}`,
        { originHost: host }
      );
      this.emitDiagnostic(session, handle, entry);
    });

    page.on('crash', () => {
      handle.isLoading = false;
      handle.error = 'The page renderer crashed. Reload to recover.';
      const entry = this.recordDiagnostic(session, 'crash', 'Tab renderer crashed');
      this.emitDiagnostic(session, handle, entry);
      void this.emitTabState(session, handle);
    });

    session.tabs.set(tabId, handle);
    return this.snapshotTab(handle);
  }

  getTab(sessionId: string, tabId: string): { session: HeadlessSession; tab: HeadlessTabHandle } {
    const session = this.requireSession(sessionId);
    const tab = session.tabs.get(tabId);
    if (!tab) {
      throw new HeadlessError('TAB_NOT_FOUND', 'Headless tab not found.', 404);
    }
    return { session, tab };
  }

  async closeTab(sessionId: string, tabId: string): Promise<boolean> {
    const session = this.requireSession(sessionId);
    const tab = session.tabs.get(tabId);
    if (!tab) return false;
    session.tabs.delete(tabId);
    await this.stopDomMirror(tab);
    await this.stopScreencast(tab);
    await withTimeout(tab.page.close({ runBeforeUnload: false }), 1_500);
    // Closing the last tab in a session destroys the empty session so the active engine lock is released
    if (session.tabs.size === 0) {
      await this.destroySession(sessionId);
    }
    return true;
  }

  async navigateTab(sessionId: string, tabId: string, rawUrl: string): Promise<HeadlessTabSnapshot> {
    const { session, tab } = this.getTab(sessionId, tabId);
    let validated: URL;
    try {
      validated = await validateHeadlessNavigationUrl(rawUrl);
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Invalid or blocked target URL.';
      tab.error = message;
      const entry = this.recordDiagnostic(session, 'ssrf_blocked', message);
      this.emitDiagnostic(session, tab, entry);
      await this.emitTabState(session, tab);
      throw new HeadlessError('URL_BLOCKED', message, 403);
    }

    tab.error = null;
    tab.isLoading = true;
    tab.lastActivityAt = Date.now();
    await this.emitTabState(session, tab);

    try {
      // Never rely solely on networkidle: commit/domcontentloaded + bounded load settle works on SPAs & streaming sites
      await tab.page.goto(validated.toString(), {
        waitUntil: 'domcontentloaded',
        timeout: config.headlessNavTimeoutMs,
      });

      // Short bounded wait for initial rendering/hydration without stalling on analytics/long-poll
      await Promise.race([
        tab.page.waitForLoadState('load', { timeout: 4500 }).catch(() => {}),
        new Promise((resolve) => setTimeout(resolve, 1800)),
      ]);

      tab.url = tab.page.url() || validated.toString();
      tab.title = (await tab.page.title().catch(() => '')) || tab.url;
      tab.error = null;
      this.recordDiagnostic(session, 'navigation', `Loaded ${validated.hostname}`, {
        originHost: validated.host,
        statusCode: 200,
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Navigation failed.';
      const isTimeout = /timeout/i.test(msg);
      tab.error = isTimeout
        ? 'Page load timed out. The site may be slow or still rendering.'
        : sanitizeDiagnosticText(msg);
      const entry = this.recordDiagnostic(
        session,
        isTimeout ? 'timeout' : 'navigation',
        tab.error,
        { originHost: validated.host }
      );
      this.emitDiagnostic(session, tab, entry);
    } finally {
      tab.isLoading = false;
      tab.lastActivityAt = Date.now();
      await this.emitTabState(session, tab);
      if (tab.domConsumers.size > 0) {
        void this.pushDomSnapshot(session, tab);
      }
    }

    return this.snapshotTab(tab);
  }

  async performAction(
    sessionId: string,
    tabId: string,
    action: 'back' | 'forward' | 'reload' | 'stop'
  ): Promise<HeadlessTabSnapshot> {
    const { session, tab } = this.getTab(sessionId, tabId);
    tab.lastActivityAt = Date.now();
    tab.error = null;

    if (action === 'stop') {
      await tab.page.evaluate(() => window.stop()).catch(() => {});
      tab.isLoading = false;
      await this.emitTabState(session, tab);
      return this.snapshotTab(tab);
    }

    tab.isLoading = true;
    await this.emitTabState(session, tab);

    try {
      if (action === 'back') {
        await tab.page.goBack({ waitUntil: 'domcontentloaded', timeout: config.headlessNavTimeoutMs });
      } else if (action === 'forward') {
        await tab.page.goForward({ waitUntil: 'domcontentloaded', timeout: config.headlessNavTimeoutMs });
      } else if (action === 'reload') {
        await tab.page.reload({ waitUntil: 'domcontentloaded', timeout: config.headlessNavTimeoutMs });
      }
      tab.url = tab.page.url() || tab.url;
      tab.title = (await tab.page.title().catch(() => '')) || tab.url;
    } catch (err) {
      tab.error = sanitizeDiagnosticText(err instanceof Error ? err.message : 'Action failed.');
    } finally {
      tab.isLoading = false;
      await this.emitTabState(session, tab);
    }

    return this.snapshotTab(tab);
  }

  async captureScreenshot(sessionId: string, tabId: string): Promise<Buffer> {
    const { session, tab } = this.getTab(sessionId, tabId);
    if (!ENGINE_CAPABILITIES[session.engine].screenshot) {
      throw new HeadlessError(
        'UNSUPPORTED_RENDER_MODE',
        `Screenshot mode is not supported on ${ENGINE_LABELS[session.engine]}.`,
        400
      );
    }
    tab.lastActivityAt = Date.now();
    return tab.page.screenshot({
      type: 'jpeg',
      quality: config.headlessScreencastQuality,
      fullPage: false,
      timeout: 8000,
    });
  }

  async attachConsumer(
    sessionId: string,
    tabId: string,
    consumer: FrameConsumer
  ): Promise<void> {
    const { session, tab } = this.getTab(sessionId, tabId);
    const caps = ENGINE_CAPABILITIES[session.engine];
    tab.screencastConsumers.add(consumer);
    tab.lastActivityAt = Date.now();

    await this.emitTabState(session, tab);

    // Push an immediate snapshot only when the active engine supports pixel screenshots
    if (caps.screenshot) {
      try {
        const buf = await tab.page.screenshot({
          type: 'jpeg',
          quality: config.headlessScreencastQuality,
          fullPage: false,
          timeout: 5000,
        });
        consumer.onFrame({
          data: buf.toString('base64'),
          width: tab.viewport.width,
          height: tab.viewport.height,
          ts: Date.now(),
        });
      } catch {
        // page may still be blank/loading
      }
    }

    if (!caps.cdpScreencast) {
      if (!session.screencastUnsupportedLogged) {
        session.screencastUnsupportedLogged = true;
        logger.info('headless.screencast.unsupported', { engine: session.engine });
      }
      return;
    }

    if (!tab.screencastActive) {
      await this.startScreencast(session, tab);
    }
  }

  async detachConsumer(sessionId: string, tabId: string, consumer: FrameConsumer): Promise<void> {
    const session = this.sessions.get(sessionId);
    const tab = session?.tabs.get(tabId);
    if (!tab) return;
    tab.screencastConsumers.delete(consumer);
    if (tab.screencastConsumers.size === 0) {
      await this.stopScreencast(tab);
    }
  }

  getDomResource(
    sessionId: string,
    token: string
  ): { session: HeadlessSession; entry: DomResourceEntry; store: SessionDomResourceStore } {
    const session = this.requireSession(sessionId);
    const entry = session.domResources.get(token);
    if (!entry) {
      throw new HeadlessError('RESOURCE_NOT_FOUND', 'DOM resource token not found.', 404);
    }
    return { session, entry, store: session.domResources };
  }

  async attachDomConsumer(
    sessionId: string,
    tabId: string,
    consumer: DomConsumer
  ): Promise<void> {
    const { session, tab } = this.getTab(sessionId, tabId);
    tab.domConsumers.add(consumer);
    tab.lastActivityAt = Date.now();

    await this.emitTabState(session, tab);
    await this.ensureDomMirrorBinding(session, tab);
    await this.pushDomSnapshot(session, tab);
  }

  async detachDomConsumer(sessionId: string, tabId: string, consumer: DomConsumer): Promise<void> {
    const session = this.sessions.get(sessionId);
    const tab = session?.tabs.get(tabId);
    if (!tab) return;
    tab.domConsumers.delete(consumer);
    if (tab.domConsumers.size === 0) {
      await this.stopDomMirror(tab);
    }
  }

  private async ensureDomMirrorBinding(
    session: HeadlessSession,
    tab: HeadlessTabHandle
  ): Promise<void> {
    if (!tab.domBindingExposed) {
      tab.domBindingExposed = true;
      try {
        await tab.page.exposeFunction('__hzDomEmit', (raw: string) => {
          if (tab.domConsumers.size === 0) return;
          let msg: { kind?: string; payload?: unknown };
          try {
            msg = JSON.parse(raw) as { kind?: string; payload?: unknown };
          } catch {
            return;
          }
          if (msg.kind === 'delta' && msg.payload) {
            const payload = msg.payload as DomMirrorDelta;
            tab.domEmitChain = tab.domEmitChain
              .then(() => {
                const baseUrl = tab.page.url() || tab.url || 'about:blank';
                const cleanDelta = sanitizeDomDelta(payload, baseUrl, session.domResources);
                const encodedLen = Buffer.byteLength(JSON.stringify(cleanDelta), 'utf8');
                tab.domDeltaCount += 1;
                tab.domBytesSent += encodedLen;
                cleanDelta.stats.deltaCount = tab.domDeltaCount;
                cleanDelta.stats.bytesSent = tab.domBytesSent;
                for (const c of tab.domConsumers) {
                  c.onDelta(cleanDelta);
                }
              })
              .catch(() => {});
          } else if (msg.kind === 'snapshot' && msg.payload) {
            const payload = msg.payload as DomMirrorSnapshot;
            tab.domEmitChain = tab.domEmitChain
              .then(() => this.emitSanitizedDomSnapshot(session, tab, payload))
              .catch(() => {});
          }
        });
      } catch {
        // Function may already be exposed on this page
      }
      try {
        await tab.page.addInitScript({ content: DOM_MIRROR_INPAGE_SCRIPT });
      } catch {
        // Ignore if page already closed
      }
    }
  }

  private async emitSanitizedDomSnapshot(
    session: HeadlessSession,
    tab: HeadlessTabHandle,
    raw: DomMirrorSnapshot
  ): Promise<void> {
    let closedShadowCount = 0;
    if (ENGINE_CAPABILITIES[session.engine].shadowDomClosedDetect) {
      try {
        if (!tab.cdp) {
          tab.cdp = await session.context.newCDPSession(tab.page);
        }
        closedShadowCount = await probeClosedShadowRootCount(session.engine, tab.cdp);
      } catch {
        closedShadowCount = 0;
      }
    }

    const clean = sanitizeDomSnapshot(raw, session.domResources, closedShadowCount);
    const encodedLen = Buffer.byteLength(JSON.stringify(clean), 'utf8');
    tab.domBytesSent += encodedLen;
    clean.stats.deltaCount = tab.domDeltaCount;
    clean.stats.bytesSent = tab.domBytesSent;

    for (const c of tab.domConsumers) {
      c.onSnapshot(clean);
    }

    // Emit honest compatibility diagnostics once per navigated URL
    if (clean.url && clean.url !== 'about:blank' && tab.domCompatNotifiedUrl !== clean.url) {
      tab.domCompatNotifiedUrl = clean.url;
      const canScreenshot = ENGINE_CAPABILITIES[session.engine].screenshot;
      const notes: string[] = [];
      if (clean.stats.canvasCount > 0) {
        notes.push(
          canScreenshot
            ? `${clean.stats.canvasCount} canvas/WebGL element(s) detected (switch to Screenshot mode for pixels)`
            : `${clean.stats.canvasCount} canvas/WebGL element(s) detected (pixel rendering unavailable on ${ENGINE_LABELS[session.engine]})`
        );
      }
      if (clean.stats.crossOriginIframeCount > 0) {
        notes.push(`${clean.stats.crossOriginIframeCount} cross-origin iframe(s) cannot be mirrored directly`);
      }
      if (clean.stats.closedShadowCount > 0) {
        notes.push(`${clean.stats.closedShadowCount} closed Shadow DOM root(s) detected (inaccessible)`);
      }
      if (clean.stats.truncated) {
        const cap = clean.stats.maxNodes ?? 12_000;
        const omitted = clean.stats.omittedNodes ?? 0;
        notes.push(
          canScreenshot
            ? `Large DOM capped at ${cap} nodes (${omitted} omitted); switch to Screenshot mode for the full page`
            : `Large DOM capped at ${cap} nodes (${omitted} omitted)`
        );
      }
      if (notes.length > 0) {
        const entry = this.recordDiagnostic(session, 'compat', notes.join('; '));
        this.emitDiagnostic(session, tab, entry);
      }
    }
  }

  async pushDomSnapshot(session: HeadlessSession, tab: HeadlessTabHandle): Promise<void> {
    if (tab.domConsumers.size === 0) return;
    try {
      const raw = await tab.page.evaluate(
        (script) => {
          // Ensure mirror script is present even on pages opened before DOM consumer attached
          if (!(window as unknown as { __hzDomMirror?: unknown }).__hzDomMirror) {
            (0, eval)(script);
          }
          const mirror = (window as unknown as {
            __hzDomMirror?: { start: () => unknown };
          }).__hzDomMirror;
          return mirror ? mirror.start() : null;
        },
        DOM_MIRROR_INPAGE_SCRIPT
      );
      tab.domMirrorActive = true;
      if (raw && typeof raw === 'object') {
        const snapshot = raw as DomMirrorSnapshot;
        const chained = tab.domEmitChain
          .then(() => this.emitSanitizedDomSnapshot(session, tab, snapshot))
          .catch(() => {});
        tab.domEmitChain = chained;
        await chained;
      }
    } catch (err) {
      const entry = this.recordDiagnostic(
        session,
        'dom_sync',
        `DOM snapshot failed: ${err instanceof Error ? err.message : 'unknown'}`
      );
      this.emitDiagnostic(session, tab, entry);
    }
  }

  private async stopDomMirror(tab: HeadlessTabHandle): Promise<void> {
    if (!tab.domMirrorActive) return;
    tab.domMirrorActive = false;
    try {
      await withTimeout(
        tab.page.evaluate(() => {
          const mirror = (window as unknown as { __hzDomMirror?: { stop: () => void } }).__hzDomMirror;
          if (mirror) mirror.stop();
        }),
        800
      );
    } catch {
      // ignore teardown errors
    }
  }

  private async startScreencast(session: HeadlessSession, tab: HeadlessTabHandle): Promise<void> {
    if (tab.screencastActive) return;
    if (!ENGINE_CAPABILITIES[session.engine].cdpScreencast) {
      if (!session.screencastUnsupportedLogged) {
        session.screencastUnsupportedLogged = true;
        logger.info('headless.screencast.unsupported', { engine: session.engine });
      }
      return;
    }

    try {
      if (!tab.cdp) {
        tab.cdp = await session.context.newCDPSession(tab.page);
      }
      const cdp = tab.cdp;
      const listener = (params: {
        data: string;
        sessionId: number;
        metadata?: { deviceWidth?: number; deviceHeight?: number };
      }) => {
        const w = params.metadata?.deviceWidth || tab.viewport.width;
        const h = params.metadata?.deviceHeight || tab.viewport.height;
        const ts = Date.now();
        for (const consumer of tab.screencastConsumers) {
          consumer.onFrame({ data: params.data, width: w, height: h, ts });
        }
        // Backpressure acknowledgment — keeps frame rate smooth without piling up memory
        cdp.send('Page.screencastFrameAck', { sessionId: params.sessionId }).catch(() => {});
      };
      tab.frameListener = listener;
      cdp.on('Page.screencastFrame', listener);
      await cdp.send('Page.startScreencast', {
        format: 'jpeg',
        quality: config.headlessScreencastQuality,
        maxWidth: tab.viewport.width,
        maxHeight: tab.viewport.height,
        everyNthFrame: 1,
      });
      tab.screencastActive = true;
    } catch (err) {
      if (!tab.screencastFailedLogged) {
        tab.screencastFailedLogged = true;
        const entry = this.recordDiagnostic(
          session,
          'ws',
          `Screencast unavailable: ${err instanceof Error ? err.message : 'unknown'}`
        );
        this.emitDiagnostic(session, tab, entry);
      }
    }
  }

  private async stopScreencast(tab: HeadlessTabHandle): Promise<void> {
    const cdp = tab.cdp;
    const listener = tab.frameListener;
    const wasActive = tab.screencastActive;
    tab.cdp = null;
    tab.frameListener = null;
    tab.screencastActive = false;
    if (!cdp) return;

    try {
      if (wasActive) {
        await withTimeout(cdp.send('Page.stopScreencast'), 800);
      }
      if (listener) {
        cdp.off('Page.screencastFrame', listener);
      }
      await withTimeout(cdp.detach(), 800);
    } catch {
      // ignore teardown errors
    }
  }

  async handleCommand(
    sessionId: string,
    tabId: string,
    cmd: HeadlessClientCommand
  ): Promise<void> {
    const { session, tab } = this.getTab(sessionId, tabId);
    tab.lastActivityAt = Date.now();

    switch (cmd.type) {
      case 'navigate':
        await this.navigateTab(sessionId, tabId, cmd.url);
        return;
      case 'action':
        await this.performAction(sessionId, tabId, cmd.action);
        return;
      case 'mouseMove':
        await tab.page.mouse.move(
          clamp(cmd.x, 0, tab.viewport.width),
          clamp(cmd.y, 0, tab.viewport.height)
        );
        return;
      case 'mouseDown':
        await tab.page.mouse.move(
          clamp(cmd.x, 0, tab.viewport.width),
          clamp(cmd.y, 0, tab.viewport.height)
        );
        await tab.page.mouse.down({ button: cmd.button ?? 'left', clickCount: cmd.clickCount ?? 1 });
        return;
      case 'mouseUp':
        await tab.page.mouse.move(
          clamp(cmd.x, 0, tab.viewport.width),
          clamp(cmd.y, 0, tab.viewport.height)
        );
        await tab.page.mouse.up({ button: cmd.button ?? 'left', clickCount: cmd.clickCount ?? 1 });
        return;
      case 'click':
        await tab.page.mouse.click(
          clamp(cmd.x, 0, tab.viewport.width),
          clamp(cmd.y, 0, tab.viewport.height),
          { button: cmd.button ?? 'left', clickCount: cmd.clickCount ?? 1 }
        );
        return;
      case 'wheel':
        if (typeof cmd.x === 'number' && typeof cmd.y === 'number') {
          await tab.page.mouse.move(
            clamp(cmd.x, 0, tab.viewport.width),
            clamp(cmd.y, 0, tab.viewport.height)
          );
        }
        await tab.page.mouse.wheel(
          clamp(cmd.deltaX, -2000, 2000),
          clamp(cmd.deltaY, -2000, 2000)
        );
        return;
      case 'keyDown':
        if (typeof cmd.key === 'string' && cmd.key.length <= 32) {
          await tab.page.keyboard.down(cmd.key);
        }
        return;
      case 'keyUp':
        if (typeof cmd.key === 'string' && cmd.key.length <= 32) {
          await tab.page.keyboard.up(cmd.key);
        }
        return;
      case 'insertText':
        if (typeof cmd.text === 'string' && cmd.text.length > 0) {
          await tab.page.keyboard.insertText(cmd.text.slice(0, MAX_TEXT_INPUT_LEN));
        }
        return;
      case 'resize': {
        const w = clamp(cmd.width, MIN_VIEWPORT.width, MAX_VIEWPORT.width);
        const h = clamp(cmd.height, MIN_VIEWPORT.height, MAX_VIEWPORT.height);
        if (w === tab.viewport.width && h === tab.viewport.height) return;
        tab.viewport = { width: w, height: h };
        await tab.page.setViewportSize({ width: w, height: h }).catch(() => {});
        if (tab.screencastActive && ENGINE_CAPABILITIES[session.engine].cdpScreencast) {
          await this.stopScreencast(tab);
          await this.startScreencast(session, tab);
        }
        await this.emitTabState(session, tab);
        return;
      }
      case 'setBlockMedia':
        session.blockHeavyMedia = Boolean(cmd.enabled);
        await this.emitTabState(session, tab);
        return;
      case 'screenshot': {
        const buf = await this.captureScreenshot(sessionId, tabId);
        const ts = Date.now();
        for (const consumer of tab.screencastConsumers) {
          consumer.onFrame({
            data: buf.toString('base64'),
            width: tab.viewport.width,
            height: tab.viewport.height,
            ts,
          });
        }
        return;
      }
      case 'domRequestSnapshot': {
        await this.pushDomSnapshot(session, tab);
        return;
      }
      case 'domClick': {
        const button = cmd.button ?? 'left';
        const clickCount = cmd.clickCount ?? 1;
        const point = await tab.page
          .evaluate(
            ({ id, rx, ry }) => {
              const mirror = (window as unknown as {
                __hzDomMirror?: {
                  getNodePoint: (id: number, rx?: number, ry?: number) => { x: number; y: number } | null;
                };
              }).__hzDomMirror;
              return mirror ? mirror.getNodePoint(id, rx, ry) : null;
            },
            { id: cmd.nodeId, rx: cmd.relX, ry: cmd.relY }
          )
          .catch(() => null);

        if (point) {
          await tab.page.mouse.click(
            clamp(point.x, 0, tab.viewport.width),
            clamp(point.y, 0, tab.viewport.height),
            { button, clickCount }
          );
        } else {
          await tab.page
            .evaluate(
              ({ id, btn, cnt }) => {
                const mirror = (window as unknown as {
                  __hzDomMirror?: {
                    clickNode: (id: number, btn: string, cnt: number) => boolean;
                  };
                }).__hzDomMirror;
                return mirror ? mirror.clickNode(id, btn, cnt) : false;
              },
              { id: cmd.nodeId, btn: button, cnt: clickCount }
            )
            .catch(() => false);
        }
        return;
      }
      case 'domPointer': {
        const point = await tab.page
          .evaluate(
            ({ id, rx, ry }) => {
              const mirror = (window as unknown as {
                __hzDomMirror?: {
                  getNodePoint: (id: number, rx?: number, ry?: number) => { x: number; y: number } | null;
                };
              }).__hzDomMirror;
              return mirror ? mirror.getNodePoint(id, rx, ry) : null;
            },
            { id: cmd.nodeId, rx: cmd.relX, ry: cmd.relY }
          )
          .catch(() => null);
        if (!point) return;
        const x = clamp(point.x, 0, tab.viewport.width);
        const y = clamp(point.y, 0, tab.viewport.height);
        if (cmd.eventType === 'move') {
          await tab.page.mouse.move(x, y);
        } else if (cmd.eventType === 'down') {
          await tab.page.mouse.move(x, y);
          await tab.page.mouse.down({ button: cmd.button ?? 'left' });
        } else {
          await tab.page.mouse.move(x, y);
          await tab.page.mouse.up({ button: cmd.button ?? 'left' });
        }
        return;
      }
      case 'domInput': {
        await tab.page
          .evaluate(
            ({ id, payload }) => {
              const mirror = (window as unknown as {
                __hzDomMirror?: {
                  applyInput: (
                    id: number,
                    payload: { value?: string; checked?: boolean; selectedIndex?: number }
                  ) => boolean;
                };
              }).__hzDomMirror;
              return mirror ? mirror.applyInput(id, payload) : false;
            },
            {
              id: cmd.nodeId,
              payload: {
                value: cmd.value,
                checked: cmd.checked,
                selectedIndex: cmd.selectedIndex,
              },
            }
          )
          .catch(() => false);
        return;
      }
      case 'domKey': {
        if (cmd.nodeId !== null) {
          await tab.page
            .evaluate((id) => {
              const mirror = (window as unknown as {
                __hzDomMirror?: { focusNode: (id: number | null) => boolean };
              }).__hzDomMirror;
              return mirror ? mirror.focusNode(id) : false;
            }, cmd.nodeId)
            .catch(() => false);
        }
        if (typeof cmd.key === 'string' && cmd.key.length > 0 && cmd.key.length <= 32) {
          if (cmd.eventType === 'down') await tab.page.keyboard.down(cmd.key);
          else await tab.page.keyboard.up(cmd.key);
        }
        return;
      }
      case 'domPaste': {
        if (cmd.nodeId !== null) {
          await tab.page
            .evaluate((id) => {
              const mirror = (window as unknown as {
                __hzDomMirror?: { focusNode: (id: number | null) => boolean };
              }).__hzDomMirror;
              return mirror ? mirror.focusNode(id) : false;
            }, cmd.nodeId)
            .catch(() => false);
        }
        if (typeof cmd.text === 'string' && cmd.text.length > 0) {
          await tab.page.keyboard.insertText(cmd.text.slice(0, MAX_TEXT_INPUT_LEN));
        }
        return;
      }
      case 'domScroll': {
        await tab.page
          .evaluate(
            ({ id, x, y }) => {
              const mirror = (window as unknown as {
                __hzDomMirror?: { scrollNode: (id: number | null, x: number, y: number) => boolean };
              }).__hzDomMirror;
              return mirror ? mirror.scrollNode(id, x, y) : false;
            },
            { id: cmd.nodeId, x: Math.round(cmd.x), y: Math.round(cmd.y) }
          )
          .catch(() => false);
        return;
      }
      case 'domFocus': {
        await tab.page
          .evaluate((id) => {
            const mirror = (window as unknown as {
              __hzDomMirror?: { focusNode: (id: number | null) => boolean };
            }).__hzDomMirror;
            return mirror ? mirror.focusNode(id) : false;
          }, cmd.nodeId)
          .catch(() => false);
        return;
      }
    }
  }

  private async reapIdleSessions(): Promise<void> {
    const now = Date.now();
    for (const [sid, session] of this.sessions.entries()) {
      const idleMs = now - session.lastActivityAt;
      if (now > session.expiresAt || idleMs > config.headlessIdleTtlMs) {
        logger.info('headless.session.reaped', { idleMs });
        await this.destroySession(sid);
      }
    }
    for (const id of ENGINE_ORDER) {
      const slot = this.engines[id];
      if (
        this.countSessionsForEngine(id) === 0 &&
        !slot.browserLaunching &&
        (slot.browser || slot.processHandle)
      ) {
        logger.info('headless.browser.reaped_orphan', { engine: id });
        await this.closeEngine(id);
      }
    }
  }

  async shutdown(): Promise<void> {
    this.shuttingDown = true;
    if (this.reaperTimer) {
      clearInterval(this.reaperTimer);
      this.reaperTimer = null;
    }
    await this.destroyAllSessions();
  }
}

export const headlessManager = new HeadlessBrowserManager();

let shutdownRegistered = false;
export function registerHeadlessShutdownHooks(): void {
  if (shutdownRegistered) return;
  shutdownRegistered = true;
  const handler = () => {
    void headlessManager.shutdown();
  };
  process.once('SIGTERM', handler);
  process.once('SIGINT', handler);
}
