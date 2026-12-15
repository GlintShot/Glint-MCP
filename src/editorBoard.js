/**
 * Chrome CDP fallback for Glint Studio Copilot tabs.
 *
 * Primary transport is the local WebSocket bridge (src/copilotBridge.js).
 * When no bridge tab is connected, attach to Chrome started with:
 *   google-chrome --remote-debugging-port=9222 --user-data-dir=/tmp/glint-chrome-debug
 *
 * Tabs are discovered through `window.__GLINT_COPILOT__.getState()` (Web
 * bridge contract). There is no board code, title or registry matching.
 */
import { chromium } from 'playwright';
import {
  TIP_BOARD_NOT_FOUND,
  normalizeTabId,
  resolveTarget,
  sortBoards,
} from './boardTarget.js';

function cliArg(flag) {
  const argv = process.argv || [];
  const idx = argv.indexOf(flag);
  if (idx < 0) return undefined;
  const next = argv[idx + 1];
  return next && !next.startsWith('--') ? next : undefined;
}

export const DEFAULT_CDP =
  process.env.GLINT_CDP_URL || cliArg('--cdp') || 'http://127.0.0.1:9222';

export const TIP_CDP =
  'Optional CDP fallback: start Chrome with --remote-debugging-port=9222 --user-data-dir=/tmp/glint-chrome-debug (or pass cdpUrl / set GLINT_CDP_URL), then open Glint Studio.';

export const CDP_METHODS = ['getState', 'getEditorState', 'dispatch', 'boardPass'];

export async function connectCdp(cdpUrl = DEFAULT_CDP) {
  try {
    return await chromium.connectOverCDP(cdpUrl);
  } catch (err) {
    const e = new Error(`cdp_unavailable: ${err?.message || err}`);
    e.code = 'cdp_unavailable';
    e.tip = TIP_CDP;
    throw e;
  }
}

export async function listPages(browser) {
  return browser.contexts().flatMap((context) => context.pages());
}

/** Read `window.__GLINT_COPILOT__.getState()` from one page; null when unavailable. */
export async function readPageState(page) {
  try {
    const state = await page.evaluate(() => {
      const g = window.__GLINT_COPILOT__;
      if (!g || typeof g.getState !== 'function') return null;
      try {
        return g.getState();
      } catch {
        return null;
      }
    });
    if (!state || typeof state !== 'object' || state.ok === false || !state.tabId) return null;
    return state;
  } catch {
    return null;
  }
}

/** Convert a Web bridge getState() snapshot into a board row (enabled tabs only). */
export function toCdpBoard(state) {
  if (!state || typeof state !== 'object' || state.ok === false) return null;
  const tabId = typeof state.tabId === 'string' ? state.tabId.trim() : '';
  if (!tabId || state.enabled === false) return null;
  const number = (value) => {
    const n = Number(value);
    return Number.isFinite(n) && n >= 0 ? Math.floor(n) : 0;
  };
  const text = (value) => (typeof value === 'string' ? value : '');
  return {
    tabId,
    title: text(state.title),
    href: text(state.href),
    enabled: true,
    paused: Boolean(state.paused),
    focused: Boolean(state.focused),
    visible: Boolean(state.visible),
    lastActiveAt: number(state.lastActiveAt),
    lastEditedAt: number(state.lastEditedAt),
    templateId: typeof state.templateId === 'string' ? state.templateId : null,
    templateName: typeof state.templateName === 'string' ? state.templateName : null,
    frameCount: number(state.frameCount),
    generation: number(state.generation),
    transport: 'cdp',
  };
}

/** Scan open pages for live `window.__GLINT_COPILOT__` tabs (deduped by tabId). */
export async function discoverBoardPages(browser) {
  const pages = await listPages(browser);
  const entries = [];
  const seen = new Set();
  for (const page of pages) {
    const state = await readPageState(page);
    const board = toCdpBoard(state);
    if (!board) continue;
    const key = normalizeTabId(board.tabId);
    if (seen.has(key)) continue;
    seen.add(key);
    entries.push({ page, board, state });
  }
  return entries;
}

/** Ranked board rows discovered over CDP (enabled tabs only). */
export async function listBoardsFromBrowser(browser) {
  const entries = await discoverBoardPages(browser);
  return sortBoards(entries.map((entry) => entry.board));
}

/**
 * Run one bridge method on a page through the `window.__GLINT_COPILOT__`
 * contract. Returns the page result object; evaluate failures become
 * `{ok:false, error:'page_error', detail}`.
 */
export async function runCdpMethod(page, method, params = {}) {
  if (!page || typeof page.evaluate !== 'function') {
    return { ok: false, error: 'page_unavailable' };
  }
  try {
    let result;
    switch (method) {
      case 'getState':
        result = await page.evaluate(() => {
          const g = window.__GLINT_COPILOT__;
          if (!g || typeof g.getState !== 'function') return { ok: false, error: 'bridge_missing' };
          return g.getState();
        });
        break;
      case 'getEditorState':
        result = await page.evaluate(() => {
          const g = window.__GLINT_COPILOT__;
          if (!g || typeof g.getEditorState !== 'function') {
            return { ok: false, error: 'bridge_missing' };
          }
          return g.getEditorState();
        });
        break;
      case 'dispatch':
        result = await page.evaluate(
          ({ op, args, present, paceMs }) => {
            const g = window.__GLINT_COPILOT__;
            if (!g || typeof g.dispatch !== 'function') return { ok: false, error: 'bridge_missing' };
            return g.dispatch(op, args || {}, { present: present !== false, paceMs });
          },
          {
            op: params.op,
            args: params.args || {},
            present: params.present,
            paceMs: params.paceMs,
          },
        );
        break;
      case 'boardPass':
        result = await page.evaluate(
          ({ sourceIndex, paceMs }) => {
            const g = window.__GLINT_COPILOT__;
            if (!g || typeof g.boardPass !== 'function') return { ok: false, error: 'bridge_missing' };
            return g.boardPass({ sourceIndex, paceMs });
          },
          { sourceIndex: params.sourceIndex, paceMs: params.paceMs },
        );
        break;
      default:
        return { ok: false, error: 'bad_method', method };
    }
    if (!result || typeof result !== 'object' || Array.isArray(result)) {
      return { ok: false, error: 'bad_response', method };
    }
    return result;
  } catch (err) {
    return { ok: false, error: 'page_error', detail: String(err?.message || err), method };
  }
}

/**
 * CDP fallback helper: connect, auto-target a live Studio tab, run `fn`, and
 * always disconnect. Target/connect failures are returned as structured
 * errors instead of throwing; errors thrown by `fn` still propagate after the
 * browser is closed.
 *
 * @param {{tabId?: string, cdpUrl?: string, connect?: Function}} options
 * @param {(page: object, board: object, ctx: {boards: Array, resolution: object}) => Promise<any>} fn
 */
export async function withCdpBoard(
  { tabId, cdpUrl = DEFAULT_CDP, connect = connectCdp } = {},
  fn,
) {
  let browser;
  try {
    browser = await connect(cdpUrl);
  } catch (err) {
    return {
      ok: false,
      error: err?.code || 'cdp_unavailable',
      detail: String(err?.message || err),
      tip: err?.tip || TIP_CDP,
      transport: 'none',
    };
  }

  try {
    let entries = [];
    try {
      entries = await discoverBoardPages(browser);
    } catch {
      entries = [];
    }
    const boards = sortBoards(entries.map((entry) => entry.board));
    const resolution = resolveTarget(boards, { tabId });
    if (!resolution.ok) {
      return { ...resolution, transport: 'cdp' };
    }
    const wanted = normalizeTabId(resolution.board.tabId);
    const entry = entries.find((item) => normalizeTabId(item.board.tabId) === wanted);
    if (!entry) {
      return {
        ok: false,
        error: 'board_not_found',
        tabId: resolution.board.tabId,
        boards,
        tip: TIP_BOARD_NOT_FOUND,
        transport: 'cdp',
      };
    }
    return await fn(entry.page, resolution.board, { boards, resolution });
  } finally {
    // Disconnect Playwright from CDP; do not quit the user's Chrome.
    await browser.close().catch(() => {});
  }
}
