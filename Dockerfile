FROM node:22-bookworm-slim

ARG LIGHTPANDA_VERSION=1.0.10
ARG LIGHTPANDA_SHA256=""
ARG LIGHTPANDA_SHA256_X86_64=72b2d02b9deddbd168e9aef5ee57636fd016585413d26f6d5846d48944343e82

ENV NODE_ENV=production \
    PORT=10000 \
    PLAYWRIGHT_BROWSERS_PATH=/ms-playwright \
    LIGHTPANDA_BINARY_PATH=/usr/local/bin/lightpanda

WORKDIR /app

# Install dependencies (repo ships bun.lock where vite@8.4.5 + esbuild@0.25.12 are resolved;
# npm 10 requires --legacy-peer-deps due to vite's peerOptional esbuild range).
# Use --ignore-scripts here so obscura-node does not download before ca-certificates are installed
# (its postinstall runs explicitly below) and bufferutil does not fail trying to run node-gyp-build
# without python3/make/g++ in node:22-bookworm-slim (it falls back to pure JS automatically).
COPY package.json package-lock.json* ./
RUN if [ -f package-lock.json ]; then \
      NODE_OBSCURA_SKIP_DOWNLOAD=1 npm ci --legacy-peer-deps --no-audit --no-fund --ignore-scripts \
      || NODE_OBSCURA_SKIP_DOWNLOAD=1 npm install --legacy-peer-deps --no-audit --no-fund --ignore-scripts; \
    else \
      NODE_OBSCURA_SKIP_DOWNLOAD=1 npm install --legacy-peer-deps --no-audit --no-fund --ignore-scripts; \
    fi

# Install Playwright Chromium headless-shell + Obscura binary + pinned Lightpanda binary (~74 MB)
RUN apt-get update && apt-get install -y --no-install-recommends curl ca-certificates \
    && npx playwright install --with-deps chromium --only-shell \
    && node node_modules/obscura-node/dist/utils/postinstall.js \
    && ARCH="$(uname -m)" \
    && case "${ARCH}" in \
      x86_64) LP_ASSET="lightpanda-x86_64-linux" ;; \
      aarch64|arm64) LP_ASSET="lightpanda-aarch64-linux" ;; \
      *) echo "Unsupported architecture for Lightpanda: ${ARCH}" >&2; exit 1 ;; \
    esac \
    && curl -fsSL --retry 3 "https://github.com/lightpanda-io/browser/releases/download/${LIGHTPANDA_VERSION}/${LP_ASSET}" -o /usr/local/bin/lightpanda \
    && EXPECTED_SHA256="${LIGHTPANDA_SHA256}" \
    && if [ -z "${EXPECTED_SHA256}" ] && [ "${LIGHTPANDA_VERSION}" = "1.0.10" ] && [ "${LP_ASSET}" = "lightpanda-x86_64-linux" ]; then EXPECTED_SHA256="${LIGHTPANDA_SHA256_X86_64}"; fi \
    && if [ -n "${EXPECTED_SHA256}" ]; then echo "${EXPECTED_SHA256}  /usr/local/bin/lightpanda" | sha256sum -c -; fi \
    && chmod 0755 /usr/local/bin/lightpanda \
    && SHELL_BIN="$(find /ms-playwright -maxdepth 4 -type f -name 'chrome-headless-shell' | head -n 1)" \
    && test -x "${SHELL_BIN}" \
    && ln -sfn "$(dirname "${SHELL_BIN}")" /ms-playwright/chrome-headless-shell-linux64 \
    && rm -rf /var/lib/apt/lists/*

# Copy application source and build frontend assets
COPY . .
RUN npm run build

# Run as a non-root user (the base node image provides 'node')
RUN chown -R node:node /app /ms-playwright /usr/local/bin/lightpanda \
    && chmod -R a+rX /ms-playwright
USER node

EXPOSE 10000

CMD ["node", "server.ts"]
