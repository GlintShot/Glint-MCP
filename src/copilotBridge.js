/**
 * Local WebSocket bridge between the MCP server and Glint Studio tabs.
 *
 * The MCP server listens on 127.0.0.1 (base port 9233, or GLINT_COPILOT_PORT;
 * 0 = ephemeral for tests) at path /copilot. A Studio tab with Allow agent on
 * connects, sends `hello`, keeps the server updated with `presence`, answers
 * `request` messages (`getState` / `getEditorState` / `dispatch` / `boardPass`)
 * and sends `bye` when the user closes agent access.
 *
 * Protocol v2. No stdout writes - diagnostics go through the injected `log`
 * callback (the MCP server forwards it to stderr).
 */
import http from 'node:http';
import { WebSocket, WebSocketServer } from 'ws';
import { sortBoards } from './boardTarget.js';

export const PROTOCOL_VERSION = 2;
export const DEFAULT_COPILOT_PORT = 9233;
export const COPILOT_PORT_RANGE = 8; // base .. base+7
export const COPILOT_HOST = '127.0.0.1';
export const COPILOT_PATH = '/copilot';
export const DEFAULT_STATE_TIMEOUT_MS = 15_000;
export const DEFAULT_LONG_TIMEOUT_MS = 180_000;
export const COPILOT_METHODS = ['getState', 'getEditorState', 'dispatch', 'boardPass'];
export const DEFAULT_ALLOWED_ORIGINS = [
  'https://glint-f0h.pages.dev',
  'https://glintshot.github.io',
];

const MAX_TAB_ID = 200;
const STRING_LIMITS = {
  title: 300,
  href: 2048,
  templateId: 120,
  templateName: 120,
};
const BOOLEAN_FIELDS = ['enabled', 'paused', 'focused', 'visible'];
const NUMBER_FIELDS = ['lastActiveAt', 'lastEditedAt', 'generation', 'frameCount'];

// ---------------------------------------------------------------------------
// Ports, timeouts and origins (pure helpers, also used by index.js/tests)
// ---------------------------------------------------------------------------

export function parseCopilotPort(value) {
  if (value === undefined || value === null || String(value).trim() === '') return null;
  const n = Number(String(value).trim());
  if (!Number.isInteger(n) || n < 0 || n > 65535) return null;
  return n;
}

/** Base port config from env: default 9233, tries base..base+7. */
export function copilotPortConfig(env = process.env) {
  const basePort = parseCopilotPort(env?.GLINT_COPILOT_PORT) ?? DEFAULT_COPILOT_PORT;
  return { basePort, range: [basePort, basePort + COPILOT_PORT_RANGE - 1] };
}

export function copilotWsUrl(port, host = COPILOT_HOST, path = COPILOT_PATH) {
  return `ws://${host}:${port}${path}`;
}

/** Ports to try: just [0] for ephemeral tests, otherwise base..base+7. */
export function copilotCandidatePorts(basePort = DEFAULT_COPILOT_PORT) {
  if (basePort === 0) return [0];
  const ports = [];
  for (let i = 0; i < COPILOT_PORT_RANGE; i += 1) {
    const port = basePort + i;
    if (port <= 65535) ports.push(port);
  }
  return ports;
}

function positiveInt(value, fallback) {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : fallback;
}

export function copilotTimeouts(env = process.env) {
  return {
    stateTimeoutMs: positiveInt(env?.GLINT_COPILOT_STATE_TIMEOUT_MS, DEFAULT_STATE_TIMEOUT_MS),
    longTimeoutMs: positiveInt(env?.GLINT_COPILOT_TIMEOUT_MS, DEFAULT_LONG_TIMEOUT_MS),
  };
}

export function normalizeOrigin(value) {
  const raw = String(value ?? '').trim();
  if (!raw) return '';
  try {
    return new URL(raw).origin.toLowerCase();
  } catch {
    return raw.replace(/\/+$/, '').toLowerCase();
  }
}

export function parseExtraOrigins(env = process.env) {
  return String(env?.GLINT_COPILOT_ORIGINS || '')
    .split(',')
    .map((entry) => normalizeOrigin(entry))
    .filter(Boolean);
}

/** No Origin header (local tools / tests) is allowed; browsers must be on the allowlist. */
export function isAllowedOrigin(origin, extraOrigins = []) {
  if (origin === undefined || origin === null || origin === '') return true;
  const normalized = normalizeOrigin(origin);
  if (!normalized || normalized === 'null') return false;
  const allowed = new Set([
    ...DEFAULT_ALLOWED_ORIGINS.map((entry) => normalizeOrigin(entry)),
    ...extraOrigins.map((entry) => normalizeOrigin(entry)),
  ]);
  if (allowed.has(normalized)) return true;
  try {
    const url = new URL(normalized);
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return false;
    return url.hostname === 'localhost' || url.hostname === '127.0.0.1';
  } catch {
    return false;
  }
}

// ---------------------------------------------------------------------------
// Message sanitizers
// ---------------------------------------------------------------------------

function clampString(value, max) {
  return value.slice(0, max);
}

/** Keep only known presence fields with sane types/lengths. */
export function sanitizePresence(input) {
  const src = input && typeof input === 'object' ? input : {};
  const out = {};
  for (const field of BOOLEAN_FIELDS) {
    if (typeof src[field] === 'boolean') out[field] = src[field];
  }
  for (const field of NUMBER_FIELDS) {
    if (src[field] === undefined || src[field] === null || src[field] === '') continue;
    const n = Number(src[field]);
    if (Number.isFinite(n) && n >= 0) out[field] = Math.floor(n);
  }
  for (const [field, max] of Object.entries(STRING_LIMITS)) {
    if (src[field] === null && (field === 'templateId' || field === 'templateName')) {
      out[field] = null;
      continue;
    }
    if (typeof src[field] === 'string') out[field] = clampString(src[field], max);
  }
  return out;
}

function defaultBoardRow(tabId) {
  return {
    tabId,
    title: '',
    href: '',
    enabled: true,
    paused: false,
    focused: false,
    visible: false,
    lastActiveAt: 0,
    lastEditedAt: 0,
    templateId: null,
    templateName: null,
    frameCount: 0,
    generation: 0,
    transport: 'ws',
    connectedAt: 0,
  };
}

function cleanTabId(value) {
  return String(value ?? '').trim().slice(0, MAX_TAB_ID);
}

// ---------------------------------------------------------------------------
// Server
// ---------------------------------------------------------------------------

/**
 * Start the Copilot bridge. Resolves to a bridge handle once listening.
 * Rejects (after cleanup) if no port in the range can be bound.
 *
 * @param {object} [options]
 * @param {NodeJS.ProcessEnv} [options.env] env for GLINT_COPILOT_* config
 * @param {number|string} [options.port] override base port (0 = ephemeral)
 * @param {string} [options.host]
 * @param {string} [options.path]
 * @param {(line:string)=>void} [options.log] stderr-style logger (never stdout)
 * @param {boolean} [options.unref] unref server/sockets/timers (default true)
 * @param {number} [options.stateTimeoutMs] getState/getEditorState timeout
 * @param {number} [options.longTimeoutMs] dispatch/boardPass timeout
 * @param {string[]} [options.origins] extra allowed origins (defaults to env)
 */
export async function startCopilotBridge(options = {}) {
  const env = options.env || process.env;
  const log = typeof options.log === 'function' ? options.log : () => {};
  const host = options.host || COPILOT_HOST;
  const path = options.path || COPILOT_PATH;
  const unref = options.unref !== false;
  const envPort = parseCopilotPort(env?.GLINT_COPILOT_PORT);
  const configuredPort = options.port !== undefined ? parseCopilotPort(options.port) : envPort;
  if (options.port === undefined && env?.GLINT_COPILOT_PORT !== undefined && envPort === null) {
    log(`invalid GLINT_COPILOT_PORT=${env.GLINT_COPILOT_PORT}; using ${DEFAULT_COPILOT_PORT}`);
  }
  const basePort = configuredPort ?? DEFAULT_COPILOT_PORT;
  const range = [basePort, basePort + COPILOT_PORT_RANGE - 1];
  const timeouts = copilotTimeouts(env);
  const stateTimeoutMs = positiveInt(options.stateTimeoutMs, timeouts.stateTimeoutMs);
  const longTimeoutMs = positiveInt(options.longTimeoutMs, timeouts.longTimeoutMs);
  const extraOrigins =
    options.origins !== undefined
      ? options.origins.map((entry) => normalizeOrigin(entry)).filter(Boolean)
      : parseExtraOrigins(env);

  /** tabId -> { socket, board } */
  const tabs = new Map();
  /** socket -> tabId */
  const socketMeta = new Map();
  /** WebSocket -> (kept for shutdown) */
  const sockets = new Set();
  /** request id -> { resolve, timer, tabId, method, socket } */
  const pendingRequests = new Map();
  let requestSeq = 0;
  let stopped = false;
  let stopPromise = null;

  const wss = new WebSocketServer({ noServer: true, clientTracking: true });

  function sendJson(ws, payload) {
    if (ws.readyState !== WebSocket.OPEN) return false;
    try {
      ws.send(JSON.stringify(payload));
      return true;
    } catch {
      return false;
    }
  }

  function closeSocket(ws, code, reason) {
    try {
      ws.close(code, reason);
    } catch {
      try {
        ws.terminate();
      } catch {
        /* already gone */
      }
    }
  }

  function finishPending(id, result) {
    const pending = pendingRequests.get(id);
    if (!pending) return;
    pendingRequests.delete(id);
    if (pending.timer) clearTimeout(pending.timer);
    pending.resolve(result);
  }

  function failPendingForSocket(ws, tabId) {
    for (const [id, pending] of [...pendingRequests.entries()]) {
      if (pending.socket !== ws) continue;
      finishPending(id, {
        ok: false,
        error: 'board_disconnected',
        tabId: tabId ?? pending.tabId,
      });
    }
  }

  function detachSocket(ws) {
    const meta = socketMeta.get(ws);
    if (!meta) return null;
    failPendingForSocket(ws, meta.tabId);
    const entry = tabs.get(meta.tabId);
    if (entry && entry.socket === ws) tabs.delete(meta.tabId);
    socketMeta.delete(ws);
    return meta.tabId;
  }

  function handleHello(ws, msg) {
    if (msg.v !== undefined && Number(msg.v) !== PROTOCOL_VERSION) {
      closeSocket(ws, 1002, 'unsupported protocol version');
      return;
    }
    // Re-hello on the same socket: detach whatever it was registered as first.
    detachSocket(ws);

    const tabId = cleanTabId(msg.tabId);
    if (!tabId) {
      closeSocket(ws, 1002, 'hello requires tabId');
      return;
    }

    // Same tabId reconnecting replaces the old socket.
    const existing = tabs.get(tabId);
    if (existing && existing.socket !== ws) {
      socketMeta.delete(existing.socket);
      failPendingForSocket(existing.socket, tabId);
      tabs.delete(tabId);
      closeSocket(existing.socket, 1000, 'replaced by new connection');
    }

    const presence = sanitizePresence(msg);
    const board = {
      ...defaultBoardRow(tabId),
      ...presence,
      tabId,
      transport: 'ws',
      connectedAt: Date.now(),
    };
    tabs.set(tabId, { socket: ws, board });
    socketMeta.set(ws, { tabId });
    if (!sendJson(ws, { type: 'welcome', v: PROTOCOL_VERSION, server: 'glint-mcp' })) {
      detachSocket(ws);
      closeSocket(ws, 1011, 'welcome failed');
    }
  }

  function handlePresence(ws, msg) {
    const meta = socketMeta.get(ws);
    if (!meta) return; // hello must come first
    const entry = tabs.get(meta.tabId);
    if (!entry || entry.socket !== ws) return;
    entry.board = { ...entry.board, ...sanitizePresence(msg) };
  }

  function handleResponse(ws, msg) {
    if (msg.id === undefined || msg.id === null) return;
    const id = String(msg.id);
    const pending = pendingRequests.get(id);
    if (!pending || pending.socket !== ws) return;
    const result = msg.result;
    if (result && typeof result === 'object' && !Array.isArray(result)) {
      finishPending(id, result);
    } else {
      finishPending(id, {
        ok: false,
        error: 'bad_response',
        tabId: pending.tabId,
        method: pending.method,
      });
    }
  }

  function handleBye(ws) {
    const tabId = detachSocket(ws);
    if (tabId) log(`tab ${tabId} closed agent access`);
    closeSocket(ws, 1000, 'bye');
  }

  function handleMessage(ws, raw) {
    let msg;
    try {
      msg = JSON.parse(String(raw));
    } catch {
      return;
    }
    if (!msg || typeof msg !== 'object' || Array.isArray(msg)) return;
    switch (msg.type) {
      case 'hello':
        handleHello(ws, msg);
        break;
      case 'presence':
        handlePresence(ws, msg);
        break;
      case 'response':
        handleResponse(ws, msg);
        break;
      case 'bye':
        handleBye(ws);
        break;
      default:
        break;
    }
  }

  wss.on('connection', (ws) => {
    sockets.add(ws);
    ws.on('message', (raw) => handleMessage(ws, raw));
    ws.on('close', () => {
      detachSocket(ws);
      sockets.delete(ws);
    });
    ws.on('error', () => {
      /* close event follows; never throw from a dead page socket */
    });
    if (unref) {
      try {
        ws._socket?.unref?.();
      } catch {
        /* best effort */
      }
    }
  });

  function rejectUpgrade(socket, status, message) {
    try {
      socket.write(`HTTP/1.1 ${status} ${message}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
    } catch {
      /* socket already gone */
    }
    try {
      socket.destroy();
    } catch {
      /* already gone */
    }
  }

  const server = http.createServer((req, res) => {
    res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' });
    res.end(`Glint Copilot bridge: connect with WebSocket at ${path}\n`);
  });

  server.on('upgrade', (req, socket, head) => {
    socket.on('error', () => {});
    let pathname = '';
    try {
      pathname = new URL(req.url || '/', `http://${host}`).pathname;
    } catch {
      pathname = '';
    }
    if (pathname !== path) {
      rejectUpgrade(socket, 404, 'Not Found');
      return;
    }
    if (!isAllowedOrigin(req.headers.origin, extraOrigins)) {
      log(`rejected WebSocket origin ${req.headers.origin}`);
      rejectUpgrade(socket, 403, 'Forbidden');
      return;
    }
    wss.handleUpgrade(req, socket, head, (ws) => {
      wss.emit('connection', ws, req);
    });
  });

  function listen(port) {
    return new Promise((resolve, reject) => {
      const onError = (err) => {
        server.off('listening', onListening);
        reject(err);
      };
      const onListening = () => {
        server.off('error', onError);
        resolve();
      };
      server.once('error', onError);
      server.once('listening', onListening);
      server.listen(port, host);
    });
  }

  const candidates = copilotCandidatePorts(basePort);
  let boundPort = null;
  let lastError = null;
  try {
    for (const candidate of candidates) {
      try {
        await listen(candidate);
        boundPort = candidate === 0 ? server.address().port : candidate;
        break;
      } catch (err) {
        lastError = err;
        const retryable = err?.code === 'EADDRINUSE' || err?.code === 'EACCES';
        if (!retryable) throw err;
        const isLast = candidate === candidates[candidates.length - 1];
        if (!isLast) {
          log(`copilot port ${candidate} unavailable (${err.code}); trying next`);
        }
      }
    }
    if (boundPort === null) {
      const err = new Error(
        `copilot bridge: no free port in ${range[0]}..${range[1]} (${lastError?.message || lastError})`,
      );
      err.code = 'copilot_port_unavailable';
      throw err;
    }
  } catch (err) {
    try {
      server.close();
    } catch {
      /* not listening */
    }
    try {
      wss.close();
    } catch {
      /* no clients */
    }
    throw err;
  }

  server.on('error', (err) => log(`copilot bridge error: ${err?.message || err}`));
  if (unref) server.unref();

  const url = copilotWsUrl(boundPort, host, path);
  const info = {
    url,
    port: boundPort,
    basePort,
    range,
    running: true,
  };

  // -------------------------------------------------------------------------
  // Public bridge API
  // -------------------------------------------------------------------------

  function listBoards() {
    return sortBoards([...tabs.values()].map((entry) => ({ ...entry.board })));
  }

  function hasEnabledBoards() {
    return listBoards().some((board) => board.enabled !== false);
  }

  function request(tabId, method, params = {}, { timeoutMs } = {}) {
    const clean = cleanTabId(tabId);
    if (!COPILOT_METHODS.includes(method)) {
      return Promise.resolve({ ok: false, error: 'bad_method', tabId: clean, method });
    }
    if (stopped) {
      return Promise.resolve({ ok: false, error: 'bridge_stopped', tabId: clean, method });
    }
    const entry = tabs.get(clean);
    if (!entry || entry.socket.readyState !== WebSocket.OPEN) {
      return Promise.resolve({ ok: false, error: 'board_disconnected', tabId: clean });
    }

    const limit =
      timeoutMs ??
      (method === 'dispatch' || method === 'boardPass' ? longTimeoutMs : stateTimeoutMs);
    const id = `req-${++requestSeq}`;

    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        finishPending(id, { ok: false, error: 'timeout', tabId: clean, method });
      }, limit);
      if (unref) timer.unref?.();
      pendingRequests.set(id, {
        resolve,
        timer,
        tabId: clean,
        method,
        socket: entry.socket,
      });
      const payload = { type: 'request', id, method, params: params ?? {} };
      try {
        entry.socket.send(JSON.stringify(payload), (err) => {
          if (err) {
            finishPending(id, { ok: false, error: 'send_failed', tabId: clean, method });
          }
        });
      } catch {
        finishPending(id, { ok: false, error: 'send_failed', tabId: clean, method });
      }
    });
  }

  const getState = (tabId, opts) => request(tabId, 'getState', {}, opts);
  const getEditorState = (tabId, opts) => request(tabId, 'getEditorState', {}, opts);
  const dispatch = (tabId, params = {}, opts) => request(tabId, 'dispatch', params, opts);
  const boardPass = (tabId, params = {}, opts) => request(tabId, 'boardPass', params, opts);

  function stop() {
    if (stopPromise) return stopPromise;
    stopped = true;
    for (const [id, pending] of [...pendingRequests.entries()]) {
      finishPending(id, {
        ok: false,
        error: 'bridge_stopped',
        tabId: pending.tabId,
        method: pending.method,
      });
    }
    for (const ws of [...sockets]) {
      try {
        ws.terminate();
      } catch {
        /* already gone */
      }
    }
    stopPromise = new Promise((resolve) => {
      let remaining = 2;
      let done = false;
      let timer = null;
      const finish = () => {
        if (done) return;
        done = true;
        if (timer) clearTimeout(timer);
        resolve();
      };
      timer = setTimeout(finish, 500);
      if (unref) timer.unref?.();
      const onClosed = () => {
        remaining -= 1;
        if (remaining <= 0) finish();
      };
      try {
        server.close(onClosed);
      } catch {
        onClosed();
      }
      try {
        wss.close(onClosed);
      } catch {
        onClosed();
      }
    }).then(() => {
      sockets.clear();
      socketMeta.clear();
      tabs.clear();
      pendingRequests.clear();
      log('copilot bridge stopped');
    });
    return stopPromise;
  }

  const bridge = {
    host,
    path,
    port: boundPort,
    basePort,
    range,
    url,
    running: true,
    info,
    listBoards,
    hasEnabledBoards,
    request,
    getState,
    getEditorState,
    dispatch,
    boardPass,
    stop,
  };

  log(`copilot bridge listening on ${url}`);
  return bridge;
}
