# Render Deployment Guide (HorizonSRC)

## Overview
HorizonSRC runs four independent modes inside a single Node.js + Express + WebSocket service:
- **HTML**: Stateless static rewriting proxy (lightweight)
- **VBrowser**: Proxy-based JS/Fetch/XHR/SSE/WebSocket relay (lightweight)
- **VBrowser+**: Client-side Scramjet (Service Worker + WASM) + `libcurl-transport` hosted on a **separate origin**, connected to the main server's SSRF-guarded **Wisp** WebSocket gateway
- **Headless Browser**: Playwright real JS execution via CDP (`chromium`, `obscura`, or DOM-only `lightpanda`)

## Deploy Steps
1. Push this repository (including `Dockerfile` and `render.yaml`) to GitHub.
2. In Render Dashboard, choose **New -> Blueprint** and select the repository (or **New -> Web Service -> Docker** using `./Dockerfile`).
3. Confirm the health check path is `/api/health`.
4. Choose a plan:
   - **Free (512 MB RAM / 0.1 vCPU)**: Suitable for **HTML**, **VBrowser**, **VBrowser+**, and lightweight DOM-only experiments with **Lightpanda** (`HEADLESS_DEFAULT_ENGINE=lightpanda`). Instances sleep after 15 minutes of inactivity (10–30 s cold start), WebSockets disconnect on sleep, and full **Chromium** will frequently OOM under 512 MB. Set `HEADLESS_ENABLED=false` on Free if you want predictable memory usage without headless processes.
   - **Recommended for Chromium / Obscura (2 GB–4 GB RAM)**: Use a paid plan (e.g. Standard / Pro) so Chromium, tabs, and Node fit comfortably. Adjust `HEADLESS_MEMORY_LIMIT_MB` to ~70–80% of container RAM.
5. **Configure Separate Origin for VBrowser+ (Production)**:
   - Render exposes only one public HTTP port (`PORT`, e.g., `10000`). To isolate Scramjet on a separate origin without running a second paid service:
     1. Attach **two custom domains** to the same Render Web Service (for example, `https://app.example.com` for the main UI and `https://proxy.example.com` for Scramjet), **or** point a second Cloudflare/Render proxy domain to the service.
     2. Set `MAIN_APP_ORIGIN=https://app.example.com` and `SCRAMJET_PROXY_ORIGIN=https://proxy.example.com`.
     3. Keep `SCRAMJET_PROXY_PORT=0` in production (`server.ts` automatically dispatches incoming requests whose `Host` matches `SCRAMJET_PROXY_ORIGIN` strictly to the isolated Scramjet proxy app, while blocking main `/api/*` endpoints from the proxy origin).
     4. Set a persistent `PROXY_SECRET_KEY` so Wisp session token signatures survive across instances/restarts.
   - Locally (dev), `SCRAMJET_PROXY_PORT` defaults to `3001` so the separate proxy origin runs automatically on `http://localhost:3001` alongside `http://localhost:3000`.
6. Set remaining environment variables as needed and deploy.

## Key Environment Variables
| Variable | Code Default (`server/config.ts`) | Render (`render.yaml` / `Dockerfile`) | Purpose |
| --- | --- | --- | --- |
| `PORT` | `3000` | `10000` | HTTP/WebSocket listen port |
| `NODE_ENV` | `development` | `production` | Serves built Vite `dist/` assets in production |
| `REQUIRE_HTTPS` | `false` | `true` | Enforce HTTPS in production |
| `PROXY_SECRET_KEY` | (ephemeral) | (set secret) | Secret used to sign VBrowser+ Wisp short-lived tokens |
| `VBROWSER_PLUS_ENABLED` | `true` | `true` | Enable/disable VBrowser+ (Scramjet + Wisp) mode |
| `VBROWSER_PLUS_ALLOW_SAME_ORIGIN` | `false` | `true` (trial) | Allow single-origin/single-service VBrowser+ trial mode when no separate `SCRAMJET_PROXY_ORIGIN` is set (NOT isolated from `/api/*`; set `false` once using 2 domains) |
| `MAIN_APP_ORIGIN` | (auto) | `https://app.example.com` | Explicit main-app origin allowed in proxy `frame-ancestors` & `postMessage` |
| `SCRAMJET_PROXY_ORIGIN` | (unset) | `https://proxy.example.com` | Required separate hostname origin for Scramjet assets, `sw.js`, and `/vbrowser-plus/frame` |
| `SCRAMJET_PROXY_PORT` | `3001` (dev) / `0` (prod) | `0` | Extra local HTTP port for separate proxy origin (`0` in single-port Render production) |
| `WISP_TOKEN_TTL_MS` | `180000` | `180000` | Short-lived Wisp upgrade token lifetime (ms) |
| `WISP_MAX_CONNECTIONS` | `40` | `40` | Global concurrent Wisp WebSocket connections |
| `WISP_MAX_CONNECTIONS_PER_IP` | `8` | `8` | Concurrent Wisp WebSocket connections per client IP |
| `WISP_MAX_STREAMS_PER_CONN` | `48` | `48` | Max multiplexed TCP streams per Wisp connection (UDP is permanently disabled) |
| `WISP_MAX_STREAMS_PER_HOST` | `16` | `16` | Max Wisp streams per destination hostname |
| `WISP_TOKEN_RATE_LIMIT_PER_MIN` | `30` | `30` | Max `/api/vbrowser-plus/session` token requests per minute per IP |
| `WISP_UPGRADE_RATE_LIMIT_PER_MIN` | `45` | `45` | Max `/wisp/` WebSocket upgrades per minute per IP |
| `WISP_IDLE_TIMEOUT_MS` | `300000` | `300000` | Idle disconnect timeout for Wisp WebSocket connections (ms) |
| `HEADLESS_ENABLED` | `true` | `true` | Enable/disable Headless browser mode (`chromium` / `obscura` / `lightpanda`) |
| `HEADLESS_DEFAULT_ENGINE` | `chromium` | `chromium` | Default engine (`chromium`, `obscura`, or `lightpanda`); UI runs strictly 1 engine at a time (`lightpanda` uses DOM mode only) |
| `OBSCURA_STEALTH` | `true` | `true` | Enable anti-fingerprinting & tracker blocking for Obscura |
| `OBSCURA_BINARY_PATH` | (auto) | (auto) | Optional custom Obscura binary path |
| `LIGHTPANDA_BINARY_PATH` | (auto) | `/usr/local/bin/lightpanda` | Optional explicit path to the Lightpanda binary |
| `LIGHTPANDA_CDP_PORT` | `0` | `0` | Lightpanda CDP TCP port (`0` allocates a free ephemeral loopback port automatically) |
| `LIGHTPANDA_CDP_MAX_CONNECTIONS` | (unset) | (unset) | Optional max CDP connections passed via `--cdp-max-connections` |
| `HEADLESS_NO_SANDBOX` | `false` | `false` | Keep sandbox ON for Chromium; set `true` only if host blocks user namespaces |
| `PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH` | (auto) | (auto) | Optional custom Chromium binary path |
| `HEADLESS_MAX_SESSIONS` | `3` | `1` | Concurrent isolated BrowserContexts |
| `HEADLESS_MAX_TABS_PER_SESSION` | `4` | `2` | Max open tabs per session |
| `HEADLESS_IDLE_TTL_MS` | `300000` | `300000` | Idle session cleanup (ms) |
| `HEADLESS_SESSION_TTL_MS` | `1200000` | `1800000` | Max session lifetime (ms) |
| `HEADLESS_NAV_TIMEOUT_MS` | `25000` | `25000` | Per-navigation timeout (ms) |
| `HEADLESS_MEMORY_LIMIT_MB` | `1400` | `1400` | Soft RSS safety guard before launching/opening tabs |
| `HEADLESS_BLOCK_HEAVY_MEDIA` | `false` | `true` | Default media blocking to save RAM/bandwidth |
| `HEADLESS_SCREENCAST_QUALITY` | `68` | `62` | JPEG frame quality (30–90) |


## Verification Status Note
The Dockerfile, `render.yaml`, `/api/health`, REST/WS endpoints, VBrowser+ separate-origin Wisp gateway, and Playwright Chromium integration were implemented and tested **locally in this container** — **they have NOT been live-deployed or verified on Render infrastructure yet**. Lightpanda process launch/CDP behavior was wired per official Lightpanda CDP docs (`1.0.10`), while live Lightpanda binary execution remains unverified in this container where the binary is not installed.

