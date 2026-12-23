import crypto from 'node:crypto';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { getPlatformKey, loadObscura } from 'obscura-node';
import type { Browser, BrowserContext, CDPSession, Page, Route } from 'playwright';
import { chromium } from 'playwright';
import { config } from '../config.ts';
import { logger } from '../utils/logger.ts';
import {
  sanitizeDiagnosticText,
  validateChromiumRequestUrl,
  validateHeadlessNavigationUrl,
} from './headlessGuard.ts';
import type {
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

const ENGINE_ORDER: readonly HeadlessEngineId[] = ['chromium', 'obscura'];
const ENGINE_LABELS: Record<HeadlessEngineId, string> = {
  chromium: 'Chromium',
  obscura: 'Obscura',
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
  return value === 'chromium' || value === 'obscura';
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
}

export interface FrameConsumer {
  onFrame: (frame: { data: string; width: number; height: number; ts: number }) => void;
  onState: (tab: HeadlessTabSnapshot, cookieCount: number, blockHeavyMedia: boolean) => void;
  onDiagnostic: (entry: HeadlessDiagnosticEntry) => void;
  onError: (code: string, message: string) => void;
}

interface HeadlessSession {
  sessionId: string;
  engine: HeadlessEngineId;
  context: BrowserContext;
  tabs: Map<string, HeadlessTabHandle>;
  createdAt: number;
  lastActivityAt: number;
  expiresAt: number;
  blockHeavyMedia: boolean;
  diagnostics: HeadlessDiagnosticEntry[];
  nextDiagId: number;
}

function clamp(n: number, min: number, max: number): number {
  const safe = Number.isFinite(n) ? n : min;
  return Math.min(max, Math.max(min, Math.round(safe)));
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

function resolveEngineExecutable(engine: HeadlessEngineId): string | null {
  if (engine === 'obscura') {
    return resolveObscuraExecutable();
  }

  const overridePath = config.headlessExecutablePath;
  if (overridePath && fs.existsSync(overridePath)) {
    return overridePath;
  }

  for (const candidate of KNOWN_CHROMIUM_FALLBACK_PATHS) {
    if (fs.existsSync(candidate)) {
      return candidate;
    }
  }

  try {
    const defaultPath = chromium.executablePath();
    if (defaultPath && fs.existsSync(defaultPath)) {
      return defaultPath;
    }
  } catch {
    // ignore path resolution error
  }
  return null;
}

interface ObscuraProcessHandle {
  endpoint: string;
  wsEndpoint: string;
  token: string | undefined;
  pid: number | undefined;
  close: () => Promise<void>;
}

class HeadlessBrowserManager {
  private browser: Browser | null = null;
  private activeEngine: HeadlessEngineId | null = null;
  private obscuraHandle: ObscuraProcessHandle | null = null;
  private browserLaunching: Promise<Browser> | null = null;
  private launchingEngine: HeadlessEngineId | null = null;
  private launchGeneration = 0;
  private closingPromise: Promise<void> | null = null;
  private browserVersion: string | null = null;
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

  getStatus(): HeadlessStatusSnapshot {
    if (this.browser && !this.browser.isConnected()) {
      void this.closeCurrentBrowser();
    }
    const isRunning = Boolean(this.browser?.isConnected());
    const runningEngine = isRunning ? this.activeEngine : null;
    const engines: HeadlessEngineInfo[] = ENGINE_ORDER.map((id) => {
      const execPath = resolveEngineExecutable(id);
      const engineAvailable = config.headlessEnabled && Boolean(execPath);
      return {
        id,
        label: ENGINE_LABELS[id],
        available: engineAvailable,
        running: runningEngine === id,
        streamingMode: 'cdp',
        unavailableReason: !config.headlessEnabled
          ? 'Disabled by server configuration.'
          : !execPath
            ? `${ENGINE_LABELS[id]} binary is not installed on this server.`
            : null,
      };
    });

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
      browserVersion: this.browserVersion,
      activeEngine: runningEngine,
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

  private clearBrowserState(): void {
    this.browser = null;
    this.activeEngine = null;
    this.obscuraHandle = null;
    this.browserVersion = null;
  }

  private async closeBrowserInstance(
    b: Browser | null,
    obs: ObscuraProcessHandle | null,
    prevEngine: HeadlessEngineId | null
  ): Promise<void> {
    const withTimeout = <T,>(promise: Promise<T>, ms = 5_000): Promise<void> =>
      Promise.race([
        promise.then(() => undefined, () => undefined),
        new Promise<void>((resolve) => {
          const timer = setTimeout(resolve, ms);
          if (typeof timer.unref === 'function') timer.unref();
        }),
      ]);

    if (b) {
      await withTimeout(b.close());
    }
    if (obs) {
      await withTimeout(obs.close());
    }
    if (b || obs) {
      logger.info('headless.browser.closed', { engine: prevEngine ?? 'unknown' });
    }
  }

  private async closeCurrentBrowser(): Promise<void> {
    this.launchGeneration += 1;

    if (this.closingPromise) {
      await this.closingPromise;
    }

    const prevEngine = this.activeEngine;
    const b = this.browser;
    const obs = this.obscuraHandle;
    if (!b && !obs && !this.activeEngine && !this.browserVersion) {
      return;
    }
    this.clearBrowserState();

    const task = this.closeBrowserInstance(b, obs, prevEngine);
    this.closingPromise = task;
    try {
      await task;
    } finally {
      if (this.closingPromise === task) {
        this.closingPromise = null;
      }
    }
  }

  private async destroyAllSessions(): Promise<void> {
    this.launchGeneration += 1;
    const pendingLaunch = this.browserLaunching;
    const ids = Array.from(this.sessions.keys());
    for (const sid of ids) {
      await this.destroySession(sid);
    }
    await this.closeCurrentBrowser();
    if (pendingLaunch) {
      await pendingLaunch.catch(() => {});
    }
    if (this.browser || this.obscuraHandle || this.activeEngine) {
      await this.closeCurrentBrowser();
    }
  }

  private async launchEngineInstance(
    engine: HeadlessEngineId,
    execPath: string,
    generation: number
  ): Promise<{ browser: Browser; obs: ObscuraProcessHandle | null }> {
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
      if (generation !== this.launchGeneration || this.shuttingDown) {
        await obs.close().catch(() => {});
        throw new HeadlessError('LAUNCH_CANCELLED', 'Browser launch was cancelled.', 409);
      }
      try {
        const instance = await chromium.connectOverCDP(obs.endpoint, { timeout: 15_000 });
        return { browser: instance, obs };
      } catch (err) {
        await obs.close().catch(() => {});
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
    return { browser: instance, obs: null };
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

    if (this.closingPromise) {
      await this.closingPromise;
    }

    if (this.browser && !this.browser.isConnected()) {
      await this.closeCurrentBrowser();
    }

    // Strict single-active-engine invariant: refuse launching a second engine concurrently
    if (this.browser && this.browser.isConnected()) {
      if (this.activeEngine === engine) {
        return this.browser;
      }
      if (this.sessions.size === 0) {
        await this.closeCurrentBrowser();
      } else {
        throw new HeadlessError(
          'ENGINE_CONFLICT',
          `${ENGINE_LABELS[this.activeEngine ?? 'chromium']} is currently running. Only 1 browser engine can run at a time.`,
          409
        );
      }
    }

    if (this.browserLaunching) {
      if (this.launchingEngine === engine) {
        return this.browserLaunching;
      }
      throw new HeadlessError(
        'ENGINE_CONFLICT',
        `Another browser engine (${ENGINE_LABELS[this.launchingEngine ?? 'chromium']}) is currently starting.`,
        409
      );
    }

    if (this.isMemoryPressured()) {
      throw new HeadlessError(
        'MEMORY_LIMIT',
        'Server memory is currently near its safety limit. Close unused tabs or retry shortly.',
        503
      );
    }

    const myGeneration = ++this.launchGeneration;
    this.launchingEngine = engine;
    const launchPromise = this.launchEngineInstance(engine, execPath, myGeneration)
      .then(async ({ browser: instance, obs }) => {
        if (myGeneration !== this.launchGeneration || this.shuttingDown) {
          await this.closeBrowserInstance(instance, obs, engine);
          throw new HeadlessError('LAUNCH_CANCELLED', 'Browser launch was cancelled.', 409);
        }

        this.browser = instance;
        this.obscuraHandle = obs;
        this.activeEngine = engine;
        this.browserVersion = instance.version();
        this.lastUnavailableReason = null;
        logger.info('headless.browser.started', {
          engine,
          version: this.browserVersion,
          sandboxEnabled: engine === 'chromium' ? !config.headlessNoSandbox : true,
        });

        instance.on('disconnected', () => {
          logger.warn('headless.browser.disconnected', {
            engine,
            shuttingDown: this.shuttingDown,
          });
          if (this.browser === instance) {
            const currentObs = this.obscuraHandle;
            this.clearBrowserState();
            if (currentObs) {
              void currentObs.close().catch(() => {});
            }
          } else if (obs) {
            void obs.close().catch(() => {});
          }
          const existing = Array.from(this.sessions.values());
          this.sessions.clear();
          for (const sess of existing) {
            for (const tab of sess.tabs.values()) {
              for (const consumer of tab.screencastConsumers) {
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
        if (this.browserLaunching === launchPromise) {
          this.browserLaunching = null;
          this.launchingEngine = null;
        }
      });

    this.browserLaunching = launchPromise;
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
    let cookieCount = 0;
    try {
      const cookies = await session.context.cookies();
      cookieCount = cookies.length;
    } catch {
      cookieCount = 0;
    }
    const snap = this.snapshotTab(tab);
    for (const consumer of tab.screencastConsumers) {
      consumer.onState(snap, cookieCount, session.blockHeavyMedia);
    }
  }

  private emitDiagnostic(session: HeadlessSession, tab: HeadlessTabHandle, entry: HeadlessDiagnosticEntry): void {
    for (const consumer of tab.screencastConsumers) {
      consumer.onDiagnostic(entry);
    }
  }

  async createSession(
    options: { engine?: HeadlessEngineId; replaceActive?: boolean } = {}
  ): Promise<HeadlessSessionInfo> {
    if (options.engine !== undefined && !isValidHeadlessEngine(options.engine)) {
      throw new HeadlessError(
        'INVALID_ENGINE',
        'Unsupported browser engine. Use chromium or obscura.',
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

    if (this.closingPromise) {
      await this.closingPromise;
    }

    if (this.browser && !this.browser.isConnected()) {
      await this.closeCurrentBrowser();
    }

    // Reap any orphaned browser left behind with 0 active sessions before checking the engine lock
    if (
      this.sessions.size === 0 &&
      !this.browserLaunching &&
      (this.browser || this.obscuraHandle || this.activeEngine)
    ) {
      await this.closeCurrentBrowser();
    }

    // Strict single-active-engine lock: if switching engines with replaceActive, close old engine completely first
    const currentEngine =
      (this.browser?.isConnected() ? this.activeEngine : null) ??
      this.launchingEngine ??
      this.activeEngine;
    if (currentEngine && currentEngine !== requestedEngine) {
      if (options.replaceActive) {
        await this.destroyAllSessions();
      } else {
        throw new HeadlessError(
          'ENGINE_CONFLICT',
          `${ENGINE_LABELS[currentEngine]} is currently active. Only 1 browser engine can run at a time.`,
          409
        );
      }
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
        createdAt: now,
        lastActivityAt: now,
        expiresAt: now + config.headlessSessionTtlMs,
        blockHeavyMedia: config.headlessBlockHeavyMedia,
        diagnostics: [],
        nextDiagId: 1,
      };

      // Enforce SSRF/DNS validation on EVERY request made by Chromium in this context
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

        await route.continue().catch(() => {});
      });
    } catch (err) {
      if (context) {
        await context.close().catch(() => {});
      }
      if (this.sessions.size === 0) {
        await this.closeCurrentBrowser();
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
    const cookies = await session.context.cookies().catch(() => []);
    return {
      sessionId: session.sessionId,
      engine: session.engine,
      expiresAt: session.expiresAt,
      cookieCount: cookies.length,
      blockHeavyMedia: session.blockHeavyMedia,
      tabs: Array.from(session.tabs.values()).map((t) => this.snapshotTab(t)),
      diagnostics: session.diagnostics.slice(-30),
    };
  }

  async clearSessionCookies(sessionId: string): Promise<number> {
    const session = this.requireSession(sessionId);
    await session.context.clearCookies();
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
      await this.stopScreencast(tab);
      await tab.page.close({ runBeforeUnload: false }).catch(() => {});
    }
    session.tabs.clear();
    await session.context.close().catch(() => {});

    logger.info('headless.session.destroyed', { activeSessions: this.sessions.size });

    // Free browser RAM and release engine lock immediately when no sessions remain
    if (
      this.sessions.size === 0 &&
      (this.browser || this.obscuraHandle || this.activeEngine || this.browserLaunching)
    ) {
      await this.closeCurrentBrowser();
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
    await this.stopScreencast(tab);
    await tab.page.close({ runBeforeUnload: false }).catch(() => {});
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
    const { tab } = this.getTab(sessionId, tabId);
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
    tab.screencastConsumers.add(consumer);
    tab.lastActivityAt = Date.now();

    await this.emitTabState(session, tab);

    // Push an immediate snapshot so the user sees the current frame instantly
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

  private async startScreencast(session: HeadlessSession, tab: HeadlessTabHandle): Promise<void> {
    if (tab.screencastActive) return;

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
      const entry = this.recordDiagnostic(
        session,
        'ws',
        `Screencast unavailable: ${err instanceof Error ? err.message : 'unknown'}`
      );
      this.emitDiagnostic(session, tab, entry);
    }
  }

  private async stopScreencast(tab: HeadlessTabHandle): Promise<void> {
    if (!tab.cdp) {
      tab.screencastActive = false;
      return;
    }
    try {
      if (tab.screencastActive) {
        await tab.cdp.send('Page.stopScreencast').catch(() => {});
      }
      if (tab.frameListener) {
        tab.cdp.off('Page.screencastFrame', tab.frameListener);
        tab.frameListener = null;
      }
      await tab.cdp.detach().catch(() => {});
    } catch {
      // ignore teardown errors
    } finally {
      tab.cdp = null;
      tab.screencastActive = false;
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
        await tab.page.setViewportSize({ width: w, height: h });
        if (tab.screencastActive) {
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
    if (
      this.sessions.size === 0 &&
      !this.browserLaunching &&
      (this.browser || this.obscuraHandle || this.activeEngine)
    ) {
      logger.info('headless.browser.reaped_orphan', { engine: this.activeEngine ?? 'unknown' });
      await this.closeCurrentBrowser();
    }
  }

  async shutdown(): Promise<void> {
    this.shuttingDown = true;
    if (this.reaperTimer) {
      clearInterval(this.reaperTimer);
      this.reaperTimer = null;
    }
    const ids = Array.from(this.sessions.keys());
    for (const sid of ids) {
      await this.destroySession(sid);
    }
    await this.closeCurrentBrowser();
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
