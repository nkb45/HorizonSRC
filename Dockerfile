FROM node:22-bookworm-slim

ENV NODE_ENV=production \
    PORT=10000 \
    PLAYWRIGHT_BROWSERS_PATH=/ms-playwright

WORKDIR /app

# Install dependencies (repo ships bun.lock where vite@8.4.5 + esbuild@0.25.12 are resolved;
# npm 10 requires --legacy-peer-deps due to vite's peerOptional esbuild range)
COPY package.json package-lock.json* ./
RUN if [ -f package-lock.json ]; then npm ci --legacy-peer-deps --no-audit --no-fund; else npm install --legacy-peer-deps --no-audit --no-fund; fi

# Space-separated Playwright engines to install (e.g. "chromium" or "chromium firefox webkit")
# Only 1 engine ever runs concurrently in memory; installing more only increases image size.
ARG PLAYWRIGHT_BROWSERS=chromium
RUN npx playwright install --with-deps ${PLAYWRIGHT_BROWSERS} \
    && rm -rf /var/lib/apt/lists/*

# Copy application source and build frontend assets
COPY . .
RUN npm run build

# Run as a non-root user (the base node image provides 'node')
RUN chown -R node:node /app /ms-playwright
USER node

EXPOSE 10000

CMD ["node", "server.ts"]
