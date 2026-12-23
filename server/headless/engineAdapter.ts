import type { CDPSession } from 'playwright';
import type {
  HeadlessEngineCapabilities,
  HeadlessEngineId,
  HeadlessRenderMode,
  HeadlessRenderModeStatus,
} from './headlessTypes.ts';

/**
 * Explicit capability matrix for each headless browser engine.
 * Never assume two engines expose identical CDP domains or runtime features.
 */
export const ENGINE_CAPABILITIES: Record<HeadlessEngineId, HeadlessEngineCapabilities> = {
  chromium: {
    screenshot: true,
    domRendering: true,
    shadowDomOpen: true,
    shadowDomClosedDetect: true,
    cdpDomSnapshot: true,
    cdpScreencast: true,
    jsExecution: true,
    frameTree: true,
    cookies: true,
    resourceProxy: true,
    notes: [
      'Open Shadow DOM is mirrored live via MutationObserver.',
      'Closed Shadow DOM count is probed via CDP DOM.getDocument(pierce:true).',
      'Canvas/WebGL pixels cannot be reproduced as pure DOM elements; use Screenshot mode when needed.',
    ],
  },
  obscura: {
    screenshot: true,
    domRendering: true,
    shadowDomOpen: true,
    shadowDomClosedDetect: false,
    cdpDomSnapshot: false,
    cdpScreencast: true,
    jsExecution: true,
    frameTree: true,
    cookies: true,
    resourceProxy: true,
    notes: [
      'Lightweight Rust+V8 engine; binary availability is verified strictly at runtime.',
      'Closed Shadow DOM pierce probing is disabled until verified against live Obscura CDP.',
      'Canvas/WebGL pixels cannot be reproduced as pure DOM elements; use Screenshot mode when needed.',
    ],
  },
  lightpanda: {
    screenshot: false,
    domRendering: true,
    shadowDomOpen: false,
    shadowDomClosedDetect: false,
    cdpDomSnapshot: false,
    cdpScreencast: false,
    jsExecution: true,
    frameTree: false,
    cookies: false,
    resourceProxy: false,
    notes: [
      'Lightpanda はピクセルを描画しないためスクリーンショットと screencast は利用できない（DOM 方式のみ対応）。',
      'cdpDomSnapshot / shadowDomClosedDetect / frameTree / cookies / resourceProxy は実機バイナリでの未検証項目を含むため安全側で false としています。',
    ],
  },
};

export function buildRenderModeStatuses(
  engine: HeadlessEngineId,
  engineAvailable: boolean,
  engineUnavailableReason: string | null
): Record<HeadlessRenderMode, HeadlessRenderModeStatus> {
  const caps = ENGINE_CAPABILITIES[engine];

  const domAvailable = engineAvailable && caps.domRendering;
  const screenshotAvailable = engineAvailable && caps.screenshot;

  return {
    dom: {
      mode: 'dom',
      available: domAvailable,
      reason: !engineAvailable
        ? engineUnavailableReason
        : !caps.domRendering
          ? `DOM Rendering is not supported on ${engine}.`
          : null,
    },
    screenshot: {
      mode: 'screenshot',
      available: screenshotAvailable,
      reason: !engineAvailable
        ? engineUnavailableReason
        : !caps.screenshot
          ? `Screenshot mode is not supported on ${engine}.`
          : null,
    },
  };
}

/**
 * Safely probes the number of closed shadow roots on the current page via CDP.
 * Only executes on engines marked with `cdpDomSnapshot: true`.
 */
export async function probeClosedShadowRootCount(
  engine: HeadlessEngineId,
  cdp: CDPSession | null
): Promise<number> {
  if (!cdp || !ENGINE_CAPABILITIES[engine].shadowDomClosedDetect) {
    return 0;
  }
  try {
    const result = (await cdp.send('DOM.getDocument', {
      depth: -1,
      pierce: true,
    })) as { root?: unknown };
    let closedCount = 0;
    const stack: unknown[] = result.root ? [result.root] : [];
    while (stack.length > 0) {
      const node = stack.pop() as {
        children?: unknown[];
        shadowRoots?: Array<{ shadowRootType?: string; children?: unknown[] }>;
        contentDocument?: unknown;
      };
      if (!node || typeof node !== 'object') continue;
      if (Array.isArray(node.shadowRoots)) {
        for (const sr of node.shadowRoots) {
          if (sr?.shadowRootType === 'closed') closedCount += 1;
          if (Array.isArray(sr?.children)) {
            for (const c of sr.children) stack.push(c);
          }
        }
      }
      if (Array.isArray(node.children)) {
        for (const c of node.children) stack.push(c);
      }
      if (node.contentDocument) {
        stack.push(node.contentDocument);
      }
    }
    return closedCount;
  } catch {
    return 0;
  }
}
