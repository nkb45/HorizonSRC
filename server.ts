import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import express from 'express';
import { createServer as createViteServer } from 'vite';
import { config } from './server/config.ts';
import { BookmarksRepository } from './server/db/bookmarksRepo.ts';
import { getDatabase } from './server/db/database.ts';
import { HistoryRepository } from './server/db/historyRepo.ts';
import { TabsRepository } from './server/db/tabsRepo.ts';
import { attachHeadlessWebSocket } from './server/headless/headlessWsServer.ts';
import { registerHeadlessShutdownHooks } from './server/headless/headlessManager.ts';
import { attachWebSocketProxy } from './server/proxy/wsProxyService.ts';
import { createBrowserProxyRouter } from './server/routes/browserProxyRoutes.ts';
import { createCryptoRouter } from './server/routes/cryptoRoutes.ts';
import { createHeadlessRouter } from './server/routes/headlessRoutes.ts';
import { createProxyRouter } from './server/routes/proxyRoutes.ts';
import { createSearchRouter } from './server/routes/searchRoutes.ts';
import { createStateRouter } from './server/routes/stateRoutes.ts';
import { createVBrowserPlusRouter } from './server/routes/vbrowserPlusRoutes.ts';
import { logger } from './server/utils/logger.ts';
import {
  isProxyOriginHostMatch,
  isProxyOriginRequest,
} from './server/vbrowserPlus/originHelper.ts';
import {
  createScramjetProxyApp,
  createScramjetRuntimeRouter,
} from './server/vbrowserPlus/scramjetProxyApp.ts';
import { WispTokenManager } from './server/vbrowserPlus/wispAuth.ts';
import { attachWispGateway } from './server/vbrowserPlus/wispGateway.ts';

export interface HorizonServerDeps {
  wispTokenManager?: WispTokenManager;
  scramjetProxyApp?: express.Express;
}

export async function createHorizonServer(deps: HorizonServerDeps = {}) {
  const wispTokenManager =
    deps.wispTokenManager ??
    new WispTokenManager({
      secret: config.proxySecretKey,
      ttlMs: config.wispTokenTtlMs,
    });
  const scramjetApp = deps.scramjetProxyApp ?? createScramjetProxyApp(config, wispTokenManager);

  const app = express();
  app.set('trust proxy', 1);
  app.disable('x-powered-by');

  // If the incoming Host matches SCRAMJET_PROXY_ORIGIN (e.g. Render multi-domain reverse proxy),
  // dispatch strictly to the isolated Scramjet proxy app and never expose main-app /api/* routes.
  app.use((req, res, next) => {
    if (isProxyOriginHostMatch(req, config)) {
      scramjetApp(req, res, next);
      return;
    }
    next();
  });

  // Prevent the separate Scramjet proxy origin from calling any main-origin API or legacy proxy routes
  app.use((req, res, next) => {
    const isProtectedEndpoint =
      req.path === '/api' ||
      req.path.startsWith('/api/') ||
      req.path.startsWith('/browser/') ||
      req.path === '/proxy' ||
      req.path === '/proxy/asset';

    if (isProtectedEndpoint && isProxyOriginRequest(req, config)) {
      res.setHeader('Cache-Control', 'no-store');
      res.setHeader('Vary', 'Origin');
      res.status(403).json({
        ok: false,
        code: 'PROXY_ORIGIN_FORBIDDEN',
        error: 'Main API routes cannot be called from the Scramjet proxy origin.',
      });
      return;
    }
    next();
  });

  // Optional strict HTTPS enforcement when REQUIRE_HTTPS=true in production
  app.use((req, res, next) => {
    const protoHeader = req.headers['x-forwarded-proto'];
    const forwardedProto =
      typeof protoHeader === 'string'
        ? protoHeader.split(',')[0].trim().toLowerCase()
        : '';
    const isHttps = req.secure || forwardedProto === 'https';
    if (isHttps) {
      res.setHeader('Strict-Transport-Security', 'max-age=31536000; includeSubDomains');
    } else if (config.requireHttps && config.isProduction && req.path !== '/api/health') {
      res.status(403).type('text/plain').send('HTTPS is required for HorizonSRC');
      return;
    }
    next();
  });

  app.use(express.urlencoded({ extended: false, limit: '32kb' }));

  const db = getDatabase();
  const bookmarksRepo = new BookmarksRepository(db);
  const historyRepo = new HistoryRepository(db);
  const tabsRepo = new TabsRepository(db);

  app.use('/api/crypto', createCryptoRouter());
  app.use('/api/search', createSearchRouter({ appConfig: config }));
  app.use('/', createVBrowserPlusRouter({ appConfig: config, tokenManager: wispTokenManager }));
  if (config.vbrowserPlusEnabled && config.vbrowserPlusAllowSameOrigin) {
    app.use('/', createScramjetRuntimeRouter(config, wispTokenManager));
  }
  app.use('/', createHeadlessRouter());
  app.use('/api', createStateRouter({ bookmarksRepo, historyRepo, tabsRepo }));
  app.use('/', createBrowserProxyRouter());
  app.use('/', createProxyRouter(historyRepo));

  if (!config.isProduction) {
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  } else {
    const distDir = path.resolve(process.cwd(), 'dist');
    if (fs.existsSync(distDir)) {
      app.use(express.static(distDir));
      app.get('*', (_req, res) => {
        res.sendFile(path.join(distDir, 'index.html'));
      });
    }
  }

  return app;
}

const isMainModule =
  process.argv[1] && path.resolve(process.argv[1]) === path.resolve(import.meta.filename);

if (isMainModule) {
  const sharedWispTokenManager = new WispTokenManager({
    secret: config.proxySecretKey,
    ttlMs: config.wispTokenTtlMs,
  });
  const scramjetApp = createScramjetProxyApp(config, sharedWispTokenManager);

  createHorizonServer({
    wispTokenManager: sharedWispTokenManager,
    scramjetProxyApp: scramjetApp,
  })
    .then((app) => {
      const server = http.createServer(app);
      attachWebSocketProxy(server);
      attachHeadlessWebSocket(server);
      attachWispGateway(server, {
        appConfig: config,
        tokenManager: sharedWispTokenManager,
      });
      registerHeadlessShutdownHooks();
      server.on('error', (err) => {
        logger.error('server.listen_failed', {
          port: config.port,
          error: err instanceof Error ? err.message : String(err),
        });
        process.exit(1);
      });
      server.listen(config.port, '0.0.0.0', () => {
        logger.info('server.started', {
          port: config.port,
          env: config.nodeEnv,
          requireHttps: config.requireHttps,
        });
      });

      let proxyServer: http.Server | null = null;
      if (
        config.vbrowserPlusEnabled &&
        config.scramjetProxyPort > 0 &&
        config.scramjetProxyPort !== config.port
      ) {
        proxyServer = http.createServer(scramjetApp);
        proxyServer.on('error', (err) => {
          logger.error('scramjet_proxy.listen_failed', {
            port: config.scramjetProxyPort,
            error: err instanceof Error ? err.message : String(err),
          });
        });
        proxyServer.listen(config.scramjetProxyPort, '0.0.0.0', () => {
          logger.info('scramjet_proxy.started', {
            port: config.scramjetProxyPort,
            env: config.nodeEnv,
          });
        });
      }

      let closing = false;
      const closeOnSignal = () => {
        if (closing) return;
        closing = true;
        const forceTimer = setTimeout(() => process.exit(0), 2000);
        forceTimer.unref();
        proxyServer?.close();
        server.close(() => {
          clearTimeout(forceTimer);
          process.exit(0);
        });
      };
      process.once('SIGTERM', closeOnSignal);
      process.once('SIGINT', closeOnSignal);
    })
    .catch((err) => {
      logger.error('server.boot_failed', { error: err });
      process.exit(1);
    });
}
