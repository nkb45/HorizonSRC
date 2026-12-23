# Render Deployment Guide (HorizonSRC)

## Overview
HorizonSRC runs three independent modes inside a single Node.js + Express + WebSocket service:
- **HTML**: Stateless static rewriting proxy (lightweight)
- **VBrowser**: Proxy-based JS/Fetch/XHR/SSE/WebSocket relay (lightweight)
- **Headless Browser**: Playwright + Chromium real JS execution via CDP screencast over WebSocket

## Deploy Steps
1. Push this repository (including `Dockerfile` and `render.yaml`) to GitHub.
2. In Render Dashboard, choose **New -> Blueprint** and select the repository (or **New -> Web Service -> Docker** using `./Dockerfile`).
3. Confirm the health check path is `/api/health`.
4. Choose a plan:
   - **Free (512 MB RAM / 0.1 vCPU)**: Suitable for testing **HTML** and **VBrowser**. Instances sleep after 15 minutes of inactivity (10–30 s cold start), WebSockets disconnect on sleep, and Chromium will frequently OOM under 512 MB. Set `HEADLESS_ENABLED=false` on Free if you want predictable memory usage.
   - **Recommended for Headless (2 GB–4 GB RAM)**: Use a paid plan (e.g. Standard / Pro) so Chromium, tabs, and Node fit comfortably. Adjust `HEADLESS_MEMORY_LIMIT_MB` to ~70–80% of container RAM.
5. Set environment variables as needed and deploy.

## Key Environment Variables
| Variable | Default | Purpose |
| --- | --- | --- |
| `PORT` | `10000` (Render) | HTTP/WebSocket listen port |
| `NODE_ENV` | `production` | Serves built Vite `dist/` assets |
| `REQUIRE_HTTPS` | `true` | Enforce HTTPS in production |
| `HEADLESS_ENABLED` | `true` | Enable/disable Headless browser mode |
| `HEADLESS_DEFAULT_ENGINE` | `chromium` | Default engine (`chromium`, `firefox`, or `webkit`); strictly 1 engine runs at a time |
| `HEADLESS_NO_SANDBOX` | `false` | Keep sandbox ON; set `true` only if host blocks user namespaces |
| `PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH` | (auto) | Optional custom Chromium binary path |
| `PLAYWRIGHT_FIREFOX_EXECUTABLE_PATH` | (auto) | Optional custom Firefox binary path |
| `PLAYWRIGHT_WEBKIT_EXECUTABLE_PATH` | (auto) | Optional custom WebKit binary path |
| `HEADLESS_MAX_SESSIONS` | `1` | Concurrent isolated BrowserContexts |
| `HEADLESS_MAX_TABS_PER_SESSION` | `2` | Max open tabs per session |
| `HEADLESS_IDLE_TTL_MS` | `300000` | Idle session cleanup (ms) |
| `HEADLESS_SESSION_TTL_MS` | `1800000` | Max session lifetime (ms) |
| `HEADLESS_NAV_TIMEOUT_MS` | `25000` | Per-navigation timeout (ms) |
| `HEADLESS_MEMORY_LIMIT_MB` | `1400` | Soft RSS safety guard before launching/opening tabs |
| `HEADLESS_BLOCK_HEAVY_MEDIA` | `true` | Default media blocking to save RAM/bandwidth |
| `HEADLESS_SCREENCAST_QUALITY` | `62` | JPEG frame quality (1–100) |

### Optional Multiple Browser Engines
By default `Dockerfile` installs only `chromium` to keep image size small. To enable **Firefox** and **WebKit** in Render, set the Docker build argument `PLAYWRIGHT_BROWSERS="chromium firefox webkit"`. Only **1 engine is allowed to run in memory at a time** (switching closes the previous engine first). Chromium uses CDP `startScreencast`; Firefox and WebKit use bounded JPEG screenshot polling.

## Verification Status Note
The Dockerfile, `render.yaml`, `/api/health`, REST/WS endpoints, and Playwright Chromium integration were implemented and tested **locally in this container** — **they have NOT been live-deployed or verified on Render infrastructure yet**.
