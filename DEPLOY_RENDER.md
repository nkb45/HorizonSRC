# Render Deployment Guide (HorizonSRC)

## Overview
HorizonSRC runs three independent modes inside a single Node.js + Express + WebSocket service:
- **HTML**: Stateless static rewriting proxy (lightweight)
- **VBrowser**: Proxy-based JS/Fetch/XHR/SSE/WebSocket relay (lightweight)
- **Headless Browser**: Playwright real JS execution via CDP (`chromium`, `obscura`, or DOM-only `lightpanda`)

## Deploy Steps
1. Push this repository (including `Dockerfile` and `render.yaml`) to GitHub.
2. In Render Dashboard, choose **New -> Blueprint** and select the repository (or **New -> Web Service -> Docker** using `./Dockerfile`).
3. Confirm the health check path is `/api/health`.
4. Choose a plan:
   - **Free (512 MB RAM / 0.1 vCPU)**: Suitable for **HTML**, **VBrowser**, and lightweight DOM-only experiments with **Lightpanda** (`HEADLESS_DEFAULT_ENGINE=lightpanda`). Instances sleep after 15 minutes of inactivity (10–30 s cold start), WebSockets disconnect on sleep, and full **Chromium** will frequently OOM under 512 MB. Set `HEADLESS_ENABLED=false` on Free if you want predictable memory usage without headless processes.
   - **Recommended for Chromium / Obscura (2 GB–4 GB RAM)**: Use a paid plan (e.g. Standard / Pro) so Chromium, tabs, and Node fit comfortably. Adjust `HEADLESS_MEMORY_LIMIT_MB` to ~70–80% of container RAM.
5. Set environment variables as needed and deploy.

## Key Environment Variables
| Variable | Code Default (`server/config.ts`) | Render (`render.yaml` / `Dockerfile`) | Purpose |
| --- | --- | --- | --- |
| `PORT` | `3000` | `10000` | HTTP/WebSocket listen port |
| `NODE_ENV` | `development` | `production` | Serves built Vite `dist/` assets in production |
| `REQUIRE_HTTPS` | `false` | `true` | Enforce HTTPS in production |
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
The Dockerfile, `render.yaml`, `/api/health`, REST/WS endpoints, and Playwright Chromium integration were implemented and tested **locally in this container** — **they have NOT been live-deployed or verified on Render infrastructure yet**. Lightpanda process launch/CDP behavior was wired per official Lightpanda CDP docs (`1.0.10`), while live Lightpanda binary execution remains unverified in this container where the binary is not installed.

