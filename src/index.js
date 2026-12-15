#!/usr/bin/env node
/**
 * Glint MCP - agent tools for real Capture + session validate + headless export.
 *
 * Claude Code / Cursor:
 *   { "mcpServers": { "glint": { "command": "node", "args": ["/path/to/Glint-MCP/src/index.js"] } } }
 *
 * Env:
 *   GLINT_CAPTURE_ROOT - path to Glint-Capture package (for init/capture shell)
 *   GLINT_WEB_ROOT - path to Glint-Web (for headless export)
 *   GLINT_WEB_BASE - running Web preview URL (default http://127.0.0.1:4173)
 *   GLINT_COPILOT_PORT - local Copilot WS bridge base port (default 9233; tries base..base+7; 0 = ephemeral)
 *   GLINT_COPILOT_ORIGINS - extra comma-separated allowed WebSocket origins
 *   GLINT_COPILOT_TIMEOUT_MS - dispatch/boardPass request timeout (default 180000)
 *   GLINT_COPILOT_STATE_TIMEOUT_MS - getState/getEditorState request timeout (default 15000)
 *   GLINT_CDP_URL - Chrome DevTools URL for the Copilot CDP fallback (default http://127.0.0.1:9222)
 *   GLINT_PYTHON - Python 3 interpreter for Bridge tools (default: auto-detect python/python3)
 */
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  DEFAULT_CDP,
  connectCdp,
  listBoardsFromBrowser,
  runCdpMethod,
  withCdpBoard,
} from './editorBoard.js';
import {
  TIP_AMBIGUOUS_BOARD,
  TIP_BOARD_NOT_FOUND,
  cleanTabId,
  isTargetable,
  normalizeTabId,
  resolveTarget,
} from './boardTarget.js';
import {
  copilotPortConfig,
  copilotWsUrl,
  startCopilotBridge,
} from './copilotBridge.js';
import { runCaptureCommand } from './capture.js';
import { resolvePython } from './python.js';
import {
  EXPORT_TIMEOUT_MS,
  RENDER_TIMEOUT_MS,
  buildExportInvocation,
  buildRenderInvocation,
  parseTrailingJson,
} from './render.js';
import { buildBridgeAgentArgs, run, runCli } from './run.js';
import { validateSessionDir } from './session.js';
import { EDITOR_OPS, TOOL_NAMES } from './tools.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ORG_ROOT = path.resolve(__dirname, '../..');
const CAPTURE_ROOT = process.env.GLINT_CAPTURE_ROOT || path.join(ORG_ROOT, 'Glint-Capture');
const WEB_ROOT = process.env.GLINT_WEB_ROOT || path.join(ORG_ROOT, 'Glint-Web');
const BRIDGE_ROOT = process.env.GLINT_BRIDGE_ROOT || path.join(ORG_ROOT, 'Glint-Bridge');
const WEB_BASE = process.env.GLINT_WEB_BASE || 'http://127.0.0.1:4173';

// ---------------------------------------------------------------------------
// Copilot bridge (Mode 3): local WS bridge first, Chrome CDP fallback.
// Bridge failures are non-fatal - CDP fallback still works. Never log to stdout.
// ---------------------------------------------------------------------------

const COPILOT_PORT_CONFIG = copilotPortConfig(process.env);

function logStderr(line) {
  try {
    process.stderr.write(`[glint-mcp] ${line}\n`);
  } catch {
    /* stderr closed */
  }
}

let copilotBridge = null;
try {
  copilotBridge = await startCopilotBridge({ env: process.env, log: logStderr });
} catch (err) {
  logStderr(`copilot bridge unavailable: ${err?.message || err}`);
}

function bridgeInfo() {
  if (copilotBridge?.info) return copilotBridge.info;
  return {
    url: copilotWsUrl(COPILOT_PORT_CONFIG.basePort),
    port: null,
    basePort: COPILOT_PORT_CONFIG.basePort,
    range: COPILOT_PORT_CONFIG.range,
    running: false,
  };
}

function openReadyTip(info = bridgeInfo()) {
  const link = info.running
    ? `the running Glint MCP bridge at ${info.url}`
    : `the Glint MCP bridge at ${info.url} (bridge failed to start; restart the MCP server and check stderr)`;
  return `Open Glint Studio, click Allow agent, and keep that tab open. The tab connects automatically to ${link}. Optional fallback: start Chrome with --remote-debugging-port=9222 (or pass cdpUrl) and open Studio.`;
}

const TRANSPORT_ERRORS = new Set([
  'timeout',
  'board_disconnected',
  'bridge_stopped',
  'send_failed',
  'bad_method',
  'bad_response',
  'page_error',
  'page_unavailable',
  'bridge_missing',
  'bridge_unavailable',
]);

const PAGE_ERROR_TIPS = {
  paused: 'Allow agent is paused. Ask the user to resume it in Glint Studio, then retry.',
  session_disabled:
    'Allow agent is off in that tab. Ask the user to click Allow agent again, then retry.',
};

function transportTip(error) {
  switch (error) {
    case 'timeout':
      return 'The Studio tab did not answer in time. Ask the user to keep the Glint Studio tab open and in front, then retry.';
    case 'board_disconnected':
      return 'The Glint Studio tab disconnected (Allow agent turned off, tab closed, or page reloaded). Ask the user to keep Studio open with Allow agent on, then retry.';
    case 'bridge_stopped':
      return 'The Glint MCP bridge stopped before the tab answered. Restart the MCP server, then retry.';
    case 'send_failed':
      return 'The command could not be delivered to the Studio tab. Ask the user to keep the tab open with Allow agent on, then retry.';
    default:
      return 'The Glint Studio tab did not return a valid result. Ask the user to reload Studio with Allow agent on, then retry.';
  }
}

function targetSummary(board, reason) {
  return {
    tabId: board.tabId,
    title: board.title || '',
    reason,
    transport: board.transport,
    paused: !!board.paused,
    focused: !!board.focused,
    visible: !!board.visible,
  };
}

/** Add tabId/target (and actionable tips) to a page result or bridge/page failure. */
function finalizeEditorResult(pageResult, board, reason) {
  const target = targetSummary(board, reason);
  const raw =
    pageResult && typeof pageResult === 'object' && !Array.isArray(pageResult) ? pageResult : null;
  if (!raw) {
    return {
      ok: false,
      error: 'bad_response',
      tabId: board.tabId,
      target,
      tip: transportTip('bad_response'),
    };
  }
  if (raw.ok) {
    return { ok: true, tabId: board.tabId, target, ...raw };
  }
  if (TRANSPORT_ERRORS.has(raw.error)) {
    return {
      ...raw,
      ok: false,
      tabId: board.tabId,
      target,
      ...(raw.tip ? {} : { tip: transportTip(raw.error) }),
    };
  }
  return {
    ...raw,
    ok: false,
    tabId: board.tabId,
    target,
    ...(raw.tip || !PAGE_ERROR_TIPS[raw.error] ? {} : { tip: PAGE_ERROR_TIPS[raw.error] }),
  };
}

/** Auto-target failures before any page is reached. */
function targetFailureResult(resolution, { transport, info = bridgeInfo() }) {
  if (resolution.error === 'ambiguous_board') {
    return {
      ok: false,
      error: 'ambiguous_board',
      candidates: resolution.candidates,
      boards: resolution.boards,
      tip: resolution.tip || TIP_AMBIGUOUS_BOARD,
      transport,
    };
  }
  if (resolution.error === 'board_not_found') {
    const boards = resolution.boards || [];
    return {
      ok: false,
      error: 'board_not_found',
      tabId: resolution.tabId,
      boards,
      tip: boards.length
        ? resolution.tip || TIP_BOARD_NOT_FOUND
        : `${openReadyTip(info)} No connected tab matches that tabId; omit tabId to auto-target.`,
      transport,
    };
  }
  return {
    ok: false,
    error: 'no_board',
    boards: [],
    tip: openReadyTip(info),
    transport,
  };
}

function editorToolResult(result) {
  return {
    content: [{ type: 'text', text: JSON.stringify(result, null, 2) }],
    isError: !result?.ok,
  };
}

async function runEditorTool(fn) {
  try {
    return editorToolResult(await fn());
  } catch (err) {
    return editorToolResult({
      ok: false,
      error: 'internal_error',
      detail: String(err?.message || err),
    });
  }
}

async function tryListCdpBoards(cdpUrl) {
  let browser;
  try {
    browser = await connectCdp(cdpUrl || DEFAULT_CDP);
  } catch {
    return [];
  }
  try {
    return await listBoardsFromBrowser(browser);
  } catch {
    return [];
  } finally {
    await browser.close().catch(() => {});
  }
}

/** List WS boards if any, else CDP fallback; always ok:true. */
async function listEditorBoards({ tabId, cdpUrl } = {}) {
  const info = bridgeInfo();
  let wsBoards = [];
  try {
    wsBoards = copilotBridge ? copilotBridge.listBoards() : [];
  } catch {
    wsBoards = [];
  }

  let transport = 'none';
  let boards = [];
  if (wsBoards.length > 0) {
    transport = 'ws';
    boards = wsBoards;
  } else {
    const cdpBoards = await tryListCdpBoards(cdpUrl);
    if (cdpBoards.length > 0) {
      transport = 'cdp';
      boards = cdpBoards;
    }
  }

  const resolution = resolveTarget(boards, { tabId: cleanTabId(tabId) || undefined });
  let target = null;
  let tip;
  if (boards.length === 0) {
    tip = openReadyTip(info);
  } else if (resolution.ok) {
    target = {
      tabId: resolution.board.tabId,
      title: resolution.board.title || '',
      reason: resolution.reason,
    };
  } else if (resolution.error === 'ambiguous_board') {
    target = { ambiguous: true, candidates: resolution.candidates };
    tip = resolution.tip || TIP_AMBIGUOUS_BOARD;
  } else if (resolution.error === 'board_not_found') {
    tip = resolution.tip || TIP_BOARD_NOT_FOUND;
  } else {
    tip =
      'Connected Glint tabs have Allow agent off. Ask the user to click Allow agent in the Studio tab they want you to drive.';
  }

  return {
    ok: true,
    transport,
    bridge: info,
    boards,
    target,
    ...(tip ? { tip } : {}),
  };
}

async function runViaWs({ boards, tabId, method, params }) {
  const info = bridgeInfo();
  const resolution = resolveTarget(boards, { tabId: cleanTabId(tabId) || undefined });
  if (!resolution.ok) return targetFailureResult(resolution, { transport: 'ws', info });
  const { board, reason } = resolution;
  const pageResult = await copilotBridge.request(board.tabId, method, params);
  return finalizeEditorResult(pageResult, board, reason);
}

async function runViaCdp({ tabId, cdpUrl, method, params }) {
  const info = bridgeInfo();
  const result = await withCdpBoard(
    { tabId: cleanTabId(tabId) || undefined, cdpUrl },
    async (page, board, { resolution }) => {
      const pageResult = await runCdpMethod(page, method, params);
      return finalizeEditorResult(pageResult, board, resolution.reason);
    },
  );

  // Execution result (success or page/transport failure after targeting).
  if (result?.ok || result?.target) return result;

  if (result?.error === 'cdp_unavailable') {
    // CDP is only a fallback: no reachable board -> primary no_board guidance.
    const resolution = resolveTarget([], { tabId: cleanTabId(tabId) || undefined });
    return targetFailureResult(resolution, { transport: 'none', info });
  }
  if (
    result?.error === 'no_board' ||
    result?.error === 'board_not_found' ||
    result?.error === 'ambiguous_board'
  ) {
    const transport = result.transport === 'none' ? 'none' : 'cdp';
    return targetFailureResult(result, { transport, info });
  }
  return result;
}

/** WS first when any enabled WS tab exists (or an explicit WS tabId matches), else CDP fallback. */
async function runEditorMethod({ method, params = {}, tabId, cdpUrl } = {}) {
  let wsBoards = [];
  try {
    wsBoards = copilotBridge ? copilotBridge.listBoards() : [];
  } catch {
    wsBoards = [];
  }
  const wanted = normalizeTabId(tabId);
  const explicitWs =
    !!wanted && wsBoards.some((board) => normalizeTabId(board.tabId) === wanted);
  if (wsBoards.some(isTargetable) || explicitWs) {
    return runViaWs({ boards: wsBoards, tabId, method, params });
  }
  return runViaCdp({ tabId, cdpUrl, method, params });
}

/** Bridge agent steps must use -m (relative imports). No API key. */
async function runBridgeAgent(stepArgs, serial) {
  try {
    const python = await resolvePython();
    return await runCli(python.command, buildBridgeAgentArgs(stepArgs, serial), { cwd: BRIDGE_ROOT });
  } catch (err) {
    // Surface Python resolution/spawn failures as tool text (isError: true).
    return { code: 1, stdout: '', stderr: String(err?.message || err) };
  }
}

const server = new McpServer({
  name: 'glint',
  version: '0.1.0',
});

server.tool(
  'glint_validate_session',
  'Validate a Glint session folder (session.json + PNG paths). Real UI only - never invent screens.',
  {
    sessionDir: z.string().describe('Directory containing session.json and PNGs'),
  },
  async ({ sessionDir }) => {
    try {
      const result = await validateSessionDir(sessionDir);
      return {
        content: [{ type: 'text', text: JSON.stringify(result, null, 2) }],
        isError: !result.ok,
      };
    } catch (err) {
      return {
        content: [{ type: 'text', text: JSON.stringify({ ok: false, error: String(err.message || err) }) }],
        isError: true,
      };
    }
  },
);

server.tool(
  'glint_init',
  'Run `glint init` in a Flutter app directory (requires glint CLI / Capture package).',
  {
    appDir: z.string().describe('Flutter app root'),
  },
  async ({ appDir }) => {
    const cwd = path.resolve(appDir);
    const { result, via, attempts } = await runCaptureCommand(['init'], { cwd, captureRoot: CAPTURE_ROOT });
    const ok = result.code === 0;
    return {
      content: [{
        type: 'text',
        text: JSON.stringify({
          ok,
          via,
          stdout: result.stdout,
          stderr: result.stderr,
          ...(via === 'glint' ? {} : {
            tip: 'Activate CLI: dart pub global activate --source git https://github.com/GlintShot/Glint-Capture.git',
          }),
          ...(ok ? {} : { attempts }),
        }, null, 2),
      }],
      isError: !ok,
    };
  },
);

server.tool(
  'glint_capture',
  'Run glint capture in a Flutter app (writes session.json + real widget screenshots at store sizes). If no rules exist yet, run glint_discover first or write rules manually. Soft launch: one device (pixel9) for clean Web frame mapping. set auto:true to discover + write + capture in one step.',
  {
    appDir: z.string().describe('Flutter app root'),
    auto: z.boolean().default(false).describe('Discover screens from lib/ then capture'),
  },
  async ({ appDir, auto }) => {
    const cwd = path.resolve(appDir);
    const captureArgs = auto ? ['capture', '--auto'] : ['capture'];
    const { result, via, attempts } = await runCaptureCommand(captureArgs, { cwd, captureRoot: CAPTURE_ROOT });
    const ok = result.code === 0;
    return {
      content: [{
        type: 'text',
        text: JSON.stringify({
          ok,
          auto,
          via,
          stdout: result.stdout.slice(-4000),
          stderr: result.stderr.slice(-4000),
          next: 'Import glint_screenshots/ into Glint Web, or call glint_export',
          ...(ok ? {} : { attempts }),
        }, null, 2),
      }],
      isError: !ok,
    };
  },
);

server.tool(
  'glint_discover',
  'Scan a Flutter app lib/ for the best marketing-worthy screens (home, feed, features, profile, settings). Ranks by visual richness (images, lists, cards, grids). Returns top 8 by default. If developer specified exact screens, skip this and write rules directly in test/glint_screenshots_test.dart.',
  {
    appDir: z.string().describe('Flutter app root'),
    write: z.boolean().default(true),
    maxScreens: z.number().int().min(1).max(20).default(8),
  },
  async ({ appDir, write, maxScreens }) => {
    const cwd = path.resolve(appDir);
    const args = [
      'discover',
      ...(write ? ['--write'] : []),
      '--max', String(maxScreens),
    ];
    const { result, via, attempts } = await runCaptureCommand(args, { cwd, captureRoot: CAPTURE_ROOT });
    const ok = result.code === 0;
    return {
      content: [{
        type: 'text',
        text: JSON.stringify({
          ok,
          via,
          stdout: result.stdout.slice(-5000),
          stderr: result.stderr.slice(-2000),
          next: ok ? 'Review test/glint_screenshots_test.dart then glint_capture' : undefined,
          ...(ok ? {} : { attempts }),
        }, null, 2),
      }],
      isError: !ok,
    };
  },
);

server.tool(
  'glint_bridge_crawl',
  'Headless auto-crawl for CI / no-IDE use only. Needs Appium (Android) or Playwright (web). Optional ai:true needs GLINT_AI_API_KEY already in env - never ask the user for a key. Inside Cursor/Claude prefer glint_bridge_launch + screenshot/hierarchy/tap/scroll/back - YOU are the planner, zero API keys.',
  {
    target: z.string().describe('Android package (com.app) or URL for web crawl'),
    ai: z.boolean().default(false).describe('Server-side AI vision (needs key). Default false: heuristic.'),
    maxScreens: z.number().int().min(1).max(40).default(16),
  },
  async ({ target, ai, maxScreens }) => {
    const isWeb = /^https?:\/\//i.test(target);
    const args = [
      path.join(BRIDGE_ROOT, 'glint.py'),
      isWeb ? 'crawl-web' : 'crawl',
      ...(isWeb ? ['--url', target] : ['--package', target]),
      '--max-screens', String(maxScreens),
      ...(ai ? ['--ai'] : ['--no-ai']),
    ];
    const outDir = path.join(BRIDGE_ROOT, 'output');
    let python;
    try {
      ({ command: python } = await resolvePython());
    } catch (err) {
      return {
        content: [{
          type: 'text',
          text: JSON.stringify({
            ok: false,
            mode: isWeb ? 'web' : 'android',
            ai,
            error: 'python_unavailable',
            message: String(err?.message || err),
            next: 'Install Python 3 or set GLINT_PYTHON to the interpreter path, then retry.',
          }, null, 2),
        }],
        isError: true,
      };
    }
    const result = await runCli(python, args, { cwd: BRIDGE_ROOT, timeout: 300_000 });
    return {
      content: [{
        type: 'text',
        text: JSON.stringify({
          ok: result.code === 0,
          mode: isWeb ? 'web' : 'android',
          ai,
          outputDir: outDir,
          stdout: result.stdout.slice(-5000),
          stderr: result.stderr.slice(-2000),
          next: result.code === 0
            ? 'Import Glint-Bridge/output into Glint Web, or glint_export'
            : 'Need Appium (Android) or Playwright (web). For --ai set GLINT_AI_API_KEY. See Glint-Bridge README.',
        }, null, 2),
      }],
      isError: result.code !== 0,
    };
  },
);

server.tool(
  'glint_bridge_pass',
  'TOKEN-CHEAP one-shot: launch package → N true-color screenshots with scrolls between → session.json. Prefer this over looping launch/screenshot/scroll. Eye-comfort filter briefly disabled per shot then restored.',
  {
    package: z.string().describe('Android package, e.g. com.darkmintis.breathreset'),
    count: z.number().int().min(1).max(10).default(5),
    settle: z.number().default(0.9).describe('Seconds to wait after launch / scroll'),
    trueColor: z.boolean().default(true),
    swipe: z.enum(['horizontal', 'vertical']).default('horizontal'),
    serial: z.string().optional(),
  },
  async ({ package: pkg, count, settle, trueColor, swipe, serial }) => {
    const step = [
      'pass',
      pkg,
      '--count', String(count),
      '--settle', String(settle),
      '--swipe', swipe,
      ...(trueColor ? [] : ['--no-true-color']),
    ];
    const result = await runBridgeAgent(step, serial);
    return {
      content: [{ type: 'text', text: result.stdout || result.stderr }],
      isError: result.code !== 0,
    };
  },
);

server.tool(
  'glint_bridge_screenshot',
  'Agent crawl step: one true-color ADB screenshot (eye comfort briefly off). Prefer glint_bridge_pass for multi-shot packs.',
  {
    serial: z.string().optional().describe('ADB serial (omit for single device)'),
    trueColor: z.boolean().default(true),
  },
  async ({ serial, trueColor }) => {
    const result = await runBridgeAgent(
      ['screenshot', ...(trueColor ? [] : ['--no-true-color'])],
      serial,
    );
    return { content: [{ type: 'text', text: result.stdout || result.stderr }], isError: result.code !== 0 };
  },
);

server.tool(
  'glint_bridge_hierarchy',
  'Agent crawl step: dump clickable/scrollable targets + on-screen text via ADB (no Appium, no API key). Bounds are [x1,y1][x2,y2] - tap the center.',
  {
    serial: z.string().optional().describe('ADB serial (omit for single device)'),
    package: z.string().default('').describe('App package to scope the dump'),
  },
  async ({ serial, package: pkg }) => {
    const result = await runBridgeAgent(
      ['hierarchy', ...(pkg ? ['--package', pkg] : [])],
      serial,
    );
    return { content: [{ type: 'text', text: result.stdout || result.stderr }], isError: result.code !== 0 };
  },
);

server.tool(
  'glint_bridge_tap',
  'Agent crawl step: tap screen coordinates via ADB.',
  {
    x: z.number().int().describe('X pixel (center of hierarchy bounds)'),
    y: z.number().int().describe('Y pixel (center of hierarchy bounds)'),
    serial: z.string().optional(),
  },
  async ({ x, y, serial }) => {
    const result = await runBridgeAgent(['tap', String(x), String(y)], serial);
    return { content: [{ type: 'text', text: result.stdout || result.stderr }], isError: result.code !== 0 };
  },
);

server.tool(
  'glint_bridge_scroll',
  'Agent crawl step: swipe to reveal content via ADB.',
  {
    direction: z.enum(['forward', 'backward']).default('forward'),
    serial: z.string().optional(),
  },
  async ({ direction, serial }) => {
    const result = await runBridgeAgent(['scroll', direction], serial);
    return { content: [{ type: 'text', text: result.stdout || result.stderr }], isError: result.code !== 0 };
  },
);

server.tool(
  'glint_bridge_back',
  'Agent crawl step: system back button via ADB.',
  { serial: z.string().optional() },
  async ({ serial }) => {
    const result = await runBridgeAgent(['back'], serial);
    return { content: [{ type: 'text', text: result.stdout || result.stderr }], isError: result.code !== 0 };
  },
);

server.tool(
  'glint_bridge_launch',
  'Agent crawl step: cold-launch an app package via ADB monkey.',
  {
    package: z.string().describe('Android package, e.g. com.example.app'),
    serial: z.string().optional(),
  },
  async ({ package: pkg, serial }) => {
    const result = await runBridgeAgent(['launch', pkg], serial);
    return { content: [{ type: 'text', text: result.stdout || result.stderr }], isError: result.code !== 0 };
  },
);

server.tool(
  'glint_render',
  'No-browser render: design.json + screenshots → store-ready PNG ZIP via @napi-rs/canvas (no Playwright, no Fabric, no browser). Returns ZIP path + metadata.',
  {
    design: z.object({
      template: z.string().describe('Template id (e.g. "blink-play", "play-pop", "warm-glow-play")'),
      screenshots: z.array(z.string()).default([]).describe('Screenshot file paths, one per slide slot'),
      overrides: z.object({
        slides: z.record(z.object({
          headline: z.string().optional(),
          subheadline: z.string().optional(),
          text: z.string().optional(),
          color: z.string().optional(),
          frame: z.string().optional().describe('Device bezel id (e.g. pixel9, iphone16-pro). Swap without scale keeps display size.'),
          scale: z.number().optional().describe('Bezel scale; omit when swapping frame to preserve prior size'),
          marginTop: z.number().optional(),
          position: z.string().optional(),
        }).passthrough()).optional(),
      }).default({}).optional(),
      store: z.string().optional().describe('Store target (e.g. "play/phone", "ios/iphone")'),
    }).describe('Design intent: template + screenshots + per-slide overrides'),
    out: z.string().default('glint.zip').describe('Output ZIP path'),
  },
  async ({ design, out }) => {
    const { writeFile: wf, mkdir: md } = await import('node:fs/promises');
    const tmpDir = path.join(WEB_ROOT, '.glint-render');
    await md(tmpDir, { recursive: true });
    const designPath = path.join(tmpDir, `design-${Date.now()}.json`);
    const invocation = buildRenderInvocation({ design, designPath, out, webRoot: WEB_ROOT });
    await wf(designPath, JSON.stringify(invocation.design, null, 2));
    let result;
    try {
      result = await run('node', invocation.args, { cwd: WEB_ROOT, timeout: RENDER_TIMEOUT_MS });
    } catch (err) {
      return {
        content: [{
          type: 'text',
          text: JSON.stringify({
            ok: false,
            out: invocation.outPath,
            template: design.template,
            error: String(err?.message || err),
            tip: 'cd Glint-Web && npm install (needs @napi-rs/canvas). No browser needed.',
          }, null, 2),
        }],
        isError: true,
      };
    }
    const meta = parseTrailingJson(result.stdout) || {};
    return {
      content: [{
        type: 'text',
        text: JSON.stringify({
          ok: result.code === 0,
          out: invocation.outPath,
          template: design.template,
          slideCount: meta.count || 0,
          canvas: meta.canvas || null,
          stdout: result.stdout.slice(-2000),
          stderr: result.stderr.slice(-1000),
          tip: result.code !== 0
            ? 'cd Glint-Web && npm install (needs @napi-rs/canvas). No browser needed.'
            : undefined,
        }, null, 2),
      }],
      isError: result.code !== 0,
    };
  },
);

server.tool(
  'glint_export',
  'Headless export: session folder + template id → ZIP (requires Glint Web preview server + Playwright).',
  {
    sessionDir: z.string(),
    template: z.string().default('blink-play'),
    out: z.string().default('glint.zip'),
    layout: z.enum(['flat', 'fastlane']).default('flat'),
    locale: z.string().default('en-US'),
    app: z.string().default('glint'),
    base: z.string().optional(),
  },
  async ({ sessionDir, template, out, layout, locale, app, base }) => {
    const invocation = buildExportInvocation({
      sessionDir,
      template,
      out,
      layout,
      locale,
      app,
      base: base || WEB_BASE,
      webRoot: WEB_ROOT,
    });
    let result;
    try {
      result = await run('node', invocation.args, { cwd: WEB_ROOT, timeout: EXPORT_TIMEOUT_MS });
    } catch (err) {
      return {
        content: [{
          type: 'text',
          text: JSON.stringify({
            ok: false,
            out: invocation.outPath,
            error: String(err?.message || err),
            tip: 'Start Web: cd Glint-Web && npm run build && npm run preview - then retry. Install: npx playwright install chromium',
          }, null, 2),
        }],
        isError: true,
      };
    }
    const meta = parseTrailingJson(result.stdout) || {};
    return {
      content: [{
        type: 'text',
        text: JSON.stringify({
          ok: result.code === 0,
          out: invocation.outPath,
          count: meta.count ?? null,
          template: meta.templateId || template,
          stdout: result.stdout,
          stderr: result.stderr,
          tip: result.code !== 0
            ? 'Start Web: cd Glint-Web && npm run build && npm run preview - then retry. Install: npx playwright install chromium'
            : undefined,
        }, null, 2),
      }],
      isError: result.code !== 0,
    };
  },
);

server.tool(
  'glint_editor_list_boards',
  'List open Glint Studio tabs with Allow agent on, ranked by auto-target order (focused+visible → visible/focused → most recent activity), plus the resolved target. Tabs connect automatically to this MCP server\'s local WebSocket bridge - no board code and no Chrome flags needed; Chrome CDP is only a fallback when no bridge tab is connected. Call this first. If target.ambiguous is true, ask the user which tab to drive (or pass a candidate tabId); never guess or open a second editor tab.',
  {
    tabId: z.string().optional().describe('Optional internal tab id from a previous list; omit to auto-target the focused/visible/most-recent tab'),
    cdpUrl: z.string().optional().describe(`Chrome DevTools URL for the CDP fallback (default ${DEFAULT_CDP})`),
  },
  async ({ tabId, cdpUrl }) => {
    try {
      return editorToolResult(await listEditorBoards({ tabId, cdpUrl }));
    } catch (err) {
      const info = bridgeInfo();
      return editorToolResult({
        ok: true,
        transport: 'none',
        bridge: info,
        boards: [],
        target: null,
        tip: openReadyTip(info),
        detail: String(err?.message || err),
      });
    }
  },
);

server.tool(
  'glint_editor_state',
  'Read live editor state (frames, texts, transforms, active frame, locales) from the Glint Studio tab the user is working in. Auto-targets the focused+visible tab, then visible/focused, then most recent activity - users never type a board code. Pass tabId only to pin a tab returned by glint_editor_list_boards. If the result is ambiguous_board, ask the user which tab; if it is paused or session_disabled, ask the user to resume/re-enable Allow agent. Never open a new editor tab.',
  {
    tabId: z.string().optional().describe('Optional internal tab id from glint_editor_list_boards; omit to auto-target the tab the user is working in'),
    cdpUrl: z.string().optional().describe(`Chrome DevTools URL for the CDP fallback (default ${DEFAULT_CDP})`),
  },
  async ({ tabId, cdpUrl }) =>
    runEditorTool(() => runEditorMethod({ method: 'getEditorState', params: {}, tabId, cdpUrl })),
);

server.tool(
  'glint_editor_dispatch',
  'Run one canvas op on the Glint Studio tab the user is working in (auto-targeted; no board code; moves the agent cursor). Ops: selectFrame, selectDevice, setDeviceScale, setDeviceAngle, setDeviceMode, setDeviceOrbit, setScreenshot, matchDeviceTransform, remapColors, setBackground, setDeviceBezel, setScreenshotStyle, setText, addText, setLocale, setLocaleText, addGraphic, addShape, clearDecorations, extractTheme, startBlank, getEditorState. Translate captions: getEditorState (frames[].texts[] has textIndex/text/i18n) → translate each → setLocaleText { items: [{ locale, frameIndex, textIndex, text }] } → setLocale { locale } to preview. Target languages: state.locales (project) — any id from state.availableLocales works. If the target is ambiguous, ask the user or pass tabId; if the tab is paused, ask the user to Resume in Studio. Never open a new editor tab.',
  {
    tabId: z.string().optional().describe('Optional internal tab id from glint_editor_list_boards; omit to auto-target the tab the user is working in'),
    op: z.enum(EDITOR_OPS),
    args: z.record(z.any()).optional().describe('Op args, e.g. { frameIndex: 0, pct: 90 }'),
    present: z.boolean().optional().default(true).describe('Move the agent cursor / UI telepresence (default true)'),
    paceMs: z.number().optional().describe('Delay between presented steps in ms'),
    cdpUrl: z.string().optional().describe(`Chrome DevTools URL for the CDP fallback (default ${DEFAULT_CDP})`),
  },
  async ({ tabId, op, args, present, paceMs, cdpUrl }) =>
    runEditorTool(() =>
      runEditorMethod({
        method: 'dispatch',
        params: { op, args: args ?? {}, present: present ?? true, paceMs },
        tabId,
        cdpUrl,
      }),
    ),
);

server.tool(
  'glint_editor_board_pass',
  'Copilot board pass on the auto-targeted Studio tab: walk every frame left→right with the agent cursor, copying scale/angle from the source frame (shared knowledge across screenshots). No board code; auto-targets focused → visible → most recent activity. If the target is ambiguous, ask the user or pass tabId. Never open a new editor tab.',
  {
    tabId: z.string().optional().describe('Optional internal tab id from glint_editor_list_boards; omit to auto-target the tab the user is working in'),
    sourceIndex: z.number().int().optional().describe('Source frame index (default: active or 0)'),
    paceMs: z.number().optional().default(420),
    cdpUrl: z.string().optional().describe(`Chrome DevTools URL for the CDP fallback (default ${DEFAULT_CDP})`),
  },
  async ({ tabId, sourceIndex, paceMs, cdpUrl }) =>
    runEditorTool(() =>
      runEditorMethod({
        method: 'boardPass',
        params: { sourceIndex, paceMs },
        tabId,
        cdpUrl,
      }),
    ),
);

server.tool(
  'glint_ecosystem_info',
  'Return Glint ecosystem info: paths, tools, and decision guide for screenshot capture.',
  {},
  async () => {
    const info = {
      principle: 'Real UI only - never invent App Store screenshots',
      loop: 'Capture/Bridge → session.json → Web → ZIP → View',
      decisionGuide: {
        flutterApp: 'Use glint_discover (auto) or write rules manually → glint_capture → output/ → Glint Web',
        androidDevice: 'Prefer glint_bridge_pass(package, count:5) one-shot (true-color, session.json). Or step tools: launch → screenshot/hierarchy/tap/scroll. Headless CI: glint_bridge_crawl.',
        specifyScreens: 'Write rules directly in test/glint_screenshots_test.dart, skip discover',
        noScreensSpecified: 'Run glint_discover --write to auto-find best marketing screens',
        copilot: `User opens Glint Web Studio → clicks Allow agent → the Studio tab connects automatically to the MCP local WebSocket bridge (${bridgeInfo().url}). Call glint_editor_list_boards, then glint_editor_state / glint_editor_dispatch / glint_editor_board_pass. No board code and no Chrome flags needed: auto-target picks focused → visible → most recent; if ambiguous_board, ask the user or pass tabId. Paused tabs return error paused; Close disconnects the tab. Chrome CDP is an optional fallback when no bridge tab is connected.`,
      },
      goldenPath: path.join(ORG_ROOT, 'Glint-Docs/guides/golden-path.md'),
      smoke: path.join(ORG_ROOT, 'Glint-Docs/guides/smoke-checklist.md'),
      captureRoot: CAPTURE_ROOT,
      webRoot: WEB_ROOT,
      bridgeRoot: BRIDGE_ROOT,
      webBase: WEB_BASE,
      cdpUrl: DEFAULT_CDP,
      copilotBridge: bridgeInfo(),
      tools: TOOL_NAMES,
      agentNote: 'Agent is the intelligence: drive Bridge step tools yourself (no API key). Mode 2: glint_export / glint_render. Mode 3 Copilot: glint_editor_* auto-targets the user\'s connected Studio tab over the MCP local WebSocket bridge (no board code, no Chrome flags); never open a second editor tab; ask the user when the target is ambiguous.',
      tipCopilot: openReadyTip(),
    };
    return { content: [{ type: 'text', text: JSON.stringify(info, null, 2) }] };
  },
);

// ---------------------------------------------------------------------------
// Lifecycle: the bridge unrefs its server/sockets, and stops on transport
// close / SIGINT / SIGTERM so the stdio MCP process exits cleanly.
// ---------------------------------------------------------------------------

let shuttingDown = false;
async function stopCopilotBridge() {
  if (shuttingDown) return;
  shuttingDown = true;
  try {
    await copilotBridge?.stop?.();
  } catch (err) {
    logStderr(`copilot bridge stop failed: ${err?.message || err}`);
  }
}

const transport = new StdioServerTransport();
transport.onclose = () => {
  void stopCopilotBridge();
};
process.stdin.once('end', () => {
  void stopCopilotBridge();
});
process.once('SIGINT', () => {
  stopCopilotBridge().finally(() => process.exit(0));
});
process.once('SIGTERM', () => {
  stopCopilotBridge().finally(() => process.exit(0));
});
await server.connect(transport);
