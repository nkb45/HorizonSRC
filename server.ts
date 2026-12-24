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
import { createStateRouter } from './server/routes/stateRoutes.ts';
import { logger } from './server/utils/logger.ts';

export async function createHorizonServer() {
  const app = express();
  app.set('trust proxy', 1);
  app.disable('x-powered-by');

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
  createHorizonServer()
    .then((app) => {
      const server = http.createServer(app);
      attachWebSocketProxy(server);
      attachHeadlessWebSocket(server);
      registerHeadlessShutdownHooks();
      server.listen(config.port, '0.0.0.0', () => {
        logger.info('server.started', {
          port: config.port,
          env: config.nodeEnv,
          requireHttps: config.requireHttps,
        });
      });
    })
    .catch((err) => {
      logger.error('server.boot_failed', { error: err });
      process.exit(1);
    });
}
