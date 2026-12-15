import test from 'node:test';
import assert from 'node:assert/strict';
import WebSocket from 'ws';
import {
  COPILOT_PORT_RANGE,
  DEFAULT_ALLOWED_ORIGINS,
  DEFAULT_COPILOT_PORT,
  DEFAULT_LONG_TIMEOUT_MS,
  DEFAULT_STATE_TIMEOUT_MS,
  PROTOCOL_VERSION,
  copilotCandidatePorts,
  copilotPortConfig,
  copilotTimeouts,
  copilotWsUrl,
  isAllowedOrigin,
  normalizeOrigin,
  parseExtraOrigins,
  sanitizePresence,
  startCopilotBridge,
} from '../src/copilotBridge.js';
import { resolveTarget } from '../src/boardTarget.js';

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function waitFor(predicate, timeoutMs = 2000, stepMs = 10) {
  return new Promise((resolve) => {
    const started = Date.now();
    const tick = () => {
      if (predicate()) return resolve(true);
      if (Date.now() - started >= timeoutMs) return resolve(false);
      setTimeout(tick, stepMs);
    };
    tick();
  });
}

/** Real ws client with an inbox so tests can await specific server messages. */
function openClient(url, options = {}) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url, options);
    const inbox = [];
    const waiters = [];
    const closeWaiters = [];
    let closeInfo = null;

    ws.on('message', (raw) => {
      let msg;
      try {
        msg = JSON.parse(String(raw));
      } catch {
        return;
      }
      const idx = waiters.findIndex((waiter) => waiter.predicate(msg));
      if (idx >= 0) {
        const [waiter] = waiters.splice(idx, 1);
        clearTimeout(waiter.timer);
        waiter.resolve(msg);
      } else {
        inbox.push(msg);
      }
    });
    ws.on('close', (code, reason) => {
      closeInfo = { code, reason: String(reason || '') };
      for (const waiter of closeWaiters.splice(0)) waiter(closeInfo);
    });
    ws.on('error', () => {});

    const client = {
      ws,
      send(message) {
        ws.send(JSON.stringify(message));
      },
      next(predicate = () => true, timeoutMs = 3000) {
        const idx = inbox.findIndex(predicate);
        if (idx >= 0) return Promise.resolve(inbox.splice(idx, 1)[0]);
        return new Promise((res, rej) => {
          const entry = { predicate, resolve: res, timer: null };
          entry.timer = setTimeout(() => {
            const i = waiters.indexOf(entry);
            if (i >= 0) waiters.splice(i, 1);
            rej(new Error('timed out waiting for server message'));
          }, timeoutMs);
          waiters.push(entry);
        });
      },
      waitClose(timeoutMs = 3000) {
        if (closeInfo) return Promise.resolve(closeInfo);
        return new Promise((res, rej) => {
          const timer = setTimeout(() => rej(new Error('timed out waiting for close')), timeoutMs);
          closeWaiters.push((info) => {
            clearTimeout(timer);
            res(info);
          });
        });
      },
      close() {
        return new Promise((res) => {
          if (ws.readyState === WebSocket.CLOSED) return res();
          ws.once('close', () => res());
          ws.close();
        });
      },
      terminate() {
        ws.terminate();
      },
    };

    ws.once('open', () => resolve(client));
    ws.once('error', (err) => reject(err));
  });
}

/** Resolve the HTTP status of a rejected WebSocket upgrade. */
function rejectedStatus(url, options = {}) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url, options);
    ws.on('unexpected-response', (req, res) => {
      res.resume();
      resolve(res.statusCode);
    });
    ws.on('open', () => {
      ws.close();
      reject(new Error('connection should have been rejected'));
    });
    ws.on('error', (err) => {
      reject(err);
    });
  });
}

function helloMessage(overrides = {}) {
  return {
    type: 'hello',
    v: PROTOCOL_VERSION,
    tabId: 'tab-1a2b3c4d',
    enabled: true,
    paused: false,
    focused: true,
    visible: true,
    lastActiveAt: 10_000,
    lastEditedAt: 9000,
    href: 'http://localhost:4173/',
    title: 'Glint Studio',
    templateId: 'blink-play',
    templateName: 'Blink Play',
    frameCount: 3,
    generation: 4,
    ...overrides,
  };
}

async function startBridge(t, options = {}) {
  const bridge = await startCopilotBridge({
    port: 0,
    log: () => {},
    unref: false,
    ...options,
  });
  t.after(() => bridge.stop());
  return bridge;
}

async function join(bridge, overrides = {}, options = {}) {
  const client = await openClient(bridge.url, { origin: 'http://localhost:4173', ...options });
  client.send(helloMessage(overrides));
  const welcome = await client.next((msg) => msg.type === 'welcome');
  return { client, welcome };
}

// ---------------------------------------------------------------------------
// Pure config / origin / sanitizer tests
// ---------------------------------------------------------------------------

test('port config defaults to 9233, tries base..base+7 and supports ephemeral 0', () => {
  assert.equal(DEFAULT_COPILOT_PORT, 9233);
  assert.equal(COPILOT_PORT_RANGE, 8);
  assert.deepEqual(copilotPortConfig({}), { basePort: 9233, range: [9233, 9240] });
  assert.deepEqual(copilotCandidatePorts(9233), [9233, 9234, 9235, 9236, 9237, 9238, 9239, 9240]);
  assert.deepEqual(copilotCandidatePorts(0), [0]);
  assert.deepEqual(copilotPortConfig({ GLINT_COPILOT_PORT: '9250' }), { basePort: 9250, range: [9250, 9257] });
  assert.deepEqual(copilotPortConfig({ GLINT_COPILOT_PORT: '0' }), { basePort: 0, range: [0, 7] });
  assert.deepEqual(copilotPortConfig({ GLINT_COPILOT_PORT: 'nope' }), { basePort: 9233, range: [9233, 9240] });
  assert.deepEqual(copilotPortConfig({ GLINT_COPILOT_PORT: '-1' }), { basePort: 9233, range: [9233, 9240] });
  assert.equal(copilotWsUrl(9233), 'ws://127.0.0.1:9233/copilot');

  assert.equal(DEFAULT_STATE_TIMEOUT_MS, 15_000);
  assert.equal(DEFAULT_LONG_TIMEOUT_MS, 180_000);
  assert.deepEqual(copilotTimeouts({}), { stateTimeoutMs: 15_000, longTimeoutMs: 180_000 });
  assert.deepEqual(
    copilotTimeouts({ GLINT_COPILOT_STATE_TIMEOUT_MS: '200', GLINT_COPILOT_TIMEOUT_MS: '500' }),
    { stateTimeoutMs: 200, longTimeoutMs: 500 },
  );
});

test('origin allowlist accepts production, localhost and GLINT_COPILOT_ORIGINS, rejects the rest', () => {
  for (const origin of [
    undefined,
    null,
    '',
    'https://glint-f0h.pages.dev',
    'https://glintshot.github.io',
    'http://localhost',
    'http://localhost:4173',
    'https://localhost:8443',
    'http://127.0.0.1',
    'http://127.0.0.1:4173',
    'https://127.0.0.1:5173',
    'https://GLINT-F0H.pages.dev',
  ]) {
    assert.equal(isAllowedOrigin(origin), true, String(origin));
  }
  for (const origin of [
    'https://evil.example',
    'http://localhost.evil.example',
    'https://glintshot.github.io.evil.example',
    'https://glint-f0h.pages.dev.evil.example',
    'https://127.0.0.1.evil.example',
    'null',
    'file://',
    'ftp://localhost',
  ]) {
    assert.equal(isAllowedOrigin(origin), false, String(origin));
  }
  const extra = parseExtraOrigins({
    GLINT_COPILOT_ORIGINS: 'https://preview.example, https://staging.example:8443/ ',
  });
  assert.deepEqual(extra, ['https://preview.example', 'https://staging.example:8443']);
  assert.equal(isAllowedOrigin('https://preview.example', extra), true);
  assert.equal(isAllowedOrigin('https://staging.example:8443', extra), true);
  assert.equal(isAllowedOrigin('https://other.example', extra), false);
  assert.equal(normalizeOrigin('https://GLINT-F0H.pages.dev/'), 'https://glint-f0h.pages.dev');
  assert.ok(DEFAULT_ALLOWED_ORIGINS.includes('https://glint-f0h.pages.dev'));
  assert.ok(DEFAULT_ALLOWED_ORIGINS.includes('https://glintshot.github.io'));
});

test('sanitizePresence keeps known fields with valid types and drops/caps the rest', () => {
  const clean = sanitizePresence({
    enabled: false,
    paused: true,
    focused: true,
    visible: 'yes',
    lastActiveAt: '123',
    lastEditedAt: 456.7,
    generation: -1,
    frameCount: 5,
    title: 'x'.repeat(500),
    href: 42,
    templateId: 'tpl',
    templateName: null,
    tabId: 'ignored',
    transport: 'cdp',
    extra: 'drop',
  });
  assert.deepEqual(clean, {
    enabled: false,
    paused: true,
    focused: true,
    lastActiveAt: 123,
    lastEditedAt: 456,
    frameCount: 5,
    title: 'x'.repeat(300),
    templateId: 'tpl',
    templateName: null,
  });
  assert.deepEqual(sanitizePresence(null), {});
  assert.deepEqual(sanitizePresence({ focused: 'true', paused: 0, generation: 'NaN' }), {});
});

// ---------------------------------------------------------------------------
// Lifecycle / protocol tests against a real server on an ephemeral port
// ---------------------------------------------------------------------------

test('hello registers a tab, welcomes, and listBoards exposes a ws row', async (t) => {
  const bridge = await startBridge(t);
  assert.equal(bridge.running, true);
  assert.equal(bridge.basePort, 0);
  assert.ok(bridge.port > 0);
  assert.deepEqual(bridge.range, [0, 7]);
  assert.equal(bridge.url, `ws://127.0.0.1:${bridge.port}/copilot`);
  assert.deepEqual(bridge.info, {
    url: bridge.url,
    port: bridge.port,
    basePort: 0,
    range: [0, 7],
    running: true,
  });
  assert.deepEqual(bridge.listBoards(), []);

  const { client, welcome } = await join(bridge);
  t.after(() => client.close());
  assert.deepEqual(welcome, { type: 'welcome', v: 2, server: 'glint-mcp' });

  const boards = bridge.listBoards();
  assert.equal(boards.length, 1);
  const row = boards[0];
  assert.equal(row.tabId, 'tab-1a2b3c4d');
  assert.equal(row.title, 'Glint Studio');
  assert.equal(row.href, 'http://localhost:4173/');
  assert.equal(row.enabled, true);
  assert.equal(row.paused, false);
  assert.equal(row.focused, true);
  assert.equal(row.visible, true);
  assert.equal(row.lastActiveAt, 10_000);
  assert.equal(row.lastEditedAt, 9000);
  assert.equal(row.templateId, 'blink-play');
  assert.equal(row.templateName, 'Blink Play');
  assert.equal(row.frameCount, 3);
  assert.equal(row.generation, 4);
  assert.equal(row.transport, 'ws');
  assert.equal(typeof row.connectedAt, 'number');
  assert.ok(row.connectedAt > 0);
  assert.equal(bridge.hasEnabledBoards(), true);
});

test('presence snapshots merge, sanitize and never change tab identity', async (t) => {
  const bridge = await startBridge(t);
  const { client } = await join(bridge);
  t.after(() => client.close());

  client.send({
    type: 'presence',
    v: 2,
    focused: false,
    visible: false,
    paused: true,
    lastActiveAt: 11_000,
    generation: 5,
    title: 'Updated title',
    tabId: 'tab-evil',
    transport: 'cdp',
    extra: 'ignored',
  });
  assert.ok(await waitFor(() => bridge.listBoards()[0]?.generation === 5));
  const row = bridge.listBoards()[0];
  assert.equal(row.tabId, 'tab-1a2b3c4d');
  assert.equal(row.transport, 'ws');
  assert.equal(row.focused, false);
  assert.equal(row.visible, false);
  assert.equal(row.paused, true);
  assert.equal(row.title, 'Updated title');
  assert.equal(row.lastActiveAt, 11_000);
  // Fields absent from the snapshot survive the merge.
  assert.equal(row.href, 'http://localhost:4173/');
  assert.equal(row.templateId, 'blink-play');
  assert.equal(row.frameCount, 3);
  assert.equal(row.extra, undefined);

  // Invalid types are ignored; previous values survive.
  client.send({ type: 'presence', v: 2, focused: 'yes', generation: 'NaN', title: 123 });
  client.send({ type: 'presence', v: 2, generation: 6 });
  assert.ok(await waitFor(() => bridge.listBoards()[0]?.generation === 6));
  const after = bridge.listBoards()[0];
  assert.equal(after.focused, false);
  assert.equal(after.title, 'Updated title');
  assert.equal(after.paused, true);
});

test('requests carry ids, correlate out-of-order responses and forward params', async (t) => {
  const bridge = await startBridge(t);
  const { client } = await join(bridge);
  t.after(() => client.close());

  const first = bridge.getEditorState('tab-1a2b3c4d');
  const req1 = await client.next((msg) => msg.type === 'request');
  assert.equal(req1.method, 'getEditorState');
  assert.deepEqual(req1.params, {});

  const second = bridge.dispatch('tab-1a2b3c4d', {
    op: 'selectFrame',
    args: { frameIndex: 2 },
    present: true,
    paceMs: 15,
  });
  const req2 = await client.next((msg) => msg.type === 'request');
  assert.equal(req2.method, 'dispatch');
  assert.deepEqual(req2.params, { op: 'selectFrame', args: { frameIndex: 2 }, present: true, paceMs: 15 });
  assert.notEqual(req1.id, req2.id);

  // Respond out of order.
  client.send({ type: 'response', id: req2.id, result: { ok: true, generation: 8, frameIndex: 2 } });
  client.send({ type: 'response', id: req1.id, result: { ok: true, state: { frames: [] }, generation: 7 } });
  assert.deepEqual(await second, { ok: true, generation: 8, frameIndex: 2 });
  assert.deepEqual(await first, { ok: true, state: { frames: [] }, generation: 7 });

  const pass = bridge.boardPass('tab-1a2b3c4d', { sourceIndex: 1, paceMs: 30 });
  const req3 = await client.next((msg) => msg.type === 'request');
  assert.equal(req3.method, 'boardPass');
  assert.deepEqual(req3.params, { sourceIndex: 1, paceMs: 30 });
  client.send({ type: 'response', id: req3.id, result: { ok: true, generation: 9 } });
  assert.deepEqual(await pass, { ok: true, generation: 9 });

  // Unknown response ids are ignored; getState works too.
  client.send({ type: 'response', id: 'req-unknown', result: { ok: true } });
  const state = bridge.getState('tab-1a2b3c4d');
  const req4 = await client.next((msg) => msg.type === 'request');
  assert.equal(req4.method, 'getState');
  client.send({ type: 'response', id: req4.id, result: { ok: true, generation: 9 } });
  assert.deepEqual(await state, { ok: true, generation: 9 });

  // Page-level errors pass through untouched.
  const paused = bridge.dispatch('tab-1a2b3c4d', { op: 'selectFrame', args: {}, present: true });
  const req5 = await client.next((msg) => msg.type === 'request');
  client.send({ type: 'response', id: req5.id, result: { ok: false, error: 'paused', generation: 9 } });
  assert.deepEqual(await paused, { ok: false, error: 'paused', generation: 9 });

  // Non-object results become bad_response.
  const bad = bridge.getState('tab-1a2b3c4d');
  const reqBad = await client.next((msg) => msg.type === 'request');
  client.send({ type: 'response', id: reqBad.id, result: null });
  assert.deepEqual(await bad, {
    ok: false,
    error: 'bad_response',
    tabId: 'tab-1a2b3c4d',
    method: 'getState',
  });

  // Unknown tabs and bad methods never hit the wire.
  assert.deepEqual(await bridge.request('tab-missing', 'getState'), {
    ok: false,
    error: 'board_disconnected',
    tabId: 'tab-missing',
  });
  assert.deepEqual(await bridge.request('tab-1a2b3c4d', 'bogus'), {
    ok: false,
    error: 'bad_method',
    tabId: 'tab-1a2b3c4d',
    method: 'bogus',
  });
});

test('state vs long request timeouts are configurable and late responses are ignored', async (t) => {
  const bridge = await startBridge(t, { stateTimeoutMs: 80, longTimeoutMs: 140 });
  const { client } = await join(bridge);
  t.after(() => client.close());

  const statePromise = bridge.getEditorState('tab-1a2b3c4d');
  const stateReq = await client.next((msg) => msg.type === 'request');
  assert.equal(stateReq.method, 'getEditorState');
  assert.deepEqual(await statePromise, {
    ok: false,
    error: 'timeout',
    tabId: 'tab-1a2b3c4d',
    method: 'getEditorState',
  });

  const dispatchPromise = bridge.dispatch('tab-1a2b3c4d', { op: 'selectFrame', args: {}, present: true });
  const dispatchReq = await client.next((msg) => msg.type === 'request');
  assert.equal(dispatchReq.method, 'dispatch');
  assert.deepEqual(await dispatchPromise, {
    ok: false,
    error: 'timeout',
    tabId: 'tab-1a2b3c4d',
    method: 'dispatch',
  });

  // A late response after the timeout must not crash or resurrect the request.
  client.send({ type: 'response', id: stateReq.id, result: { ok: true, generation: 1 } });
  client.send({ type: 'response', id: dispatchReq.id, result: { ok: true, generation: 2 } });
  await new Promise((resolve) => setTimeout(resolve, 30));
  assert.equal(bridge.listBoards().length, 1);
});

test('disconnect while a request is pending resolves board_disconnected and removes the tab', async (t) => {
  const bridge = await startBridge(t);
  const { client } = await join(bridge);
  t.after(() => client.close());

  const pending = bridge.getEditorState('tab-1a2b3c4d');
  const req = await client.next((msg) => msg.type === 'request');
  assert.equal(req.method, 'getEditorState');
  client.terminate();
  assert.deepEqual(await pending, {
    ok: false,
    error: 'board_disconnected',
    tabId: 'tab-1a2b3c4d',
  });
  assert.ok(await waitFor(() => bridge.listBoards().length === 0));
});

test('equally active focused tabs resolve as ambiguous; explicit tabId or newer activity resolves', async (t) => {
  const bridge = await startBridge(t);
  const a = await join(bridge, {
    tabId: 'tab-a',
    title: 'Studio A',
    focused: true,
    visible: true,
    lastActiveAt: 10_000,
  });
  const b = await join(bridge, {
    tabId: 'tab-b',
    title: 'Studio B',
    focused: true,
    visible: true,
    lastActiveAt: 9500,
  });
  t.after(() => a.client.close());
  t.after(() => b.client.close());

  const boards = bridge.listBoards();
  assert.deepEqual(boards.map((row) => row.tabId), ['tab-a', 'tab-b']);

  const ambiguous = resolveTarget(boards);
  assert.equal(ambiguous.ok, false);
  assert.equal(ambiguous.error, 'ambiguous_board');
  assert.deepEqual(ambiguous.candidates.map((row) => row.tabId), ['tab-a', 'tab-b']);
  assert.equal(ambiguous.boards.length, 2);
  assert.match(ambiguous.tip, /Ask the user/);

  const pinned = resolveTarget(boards, { tabId: ' TAB-B ' });
  assert.equal(pinned.ok, true);
  assert.equal(pinned.board.tabId, 'tab-b');
  assert.equal(pinned.reason, 'explicit');

  // Moving one tab outside the 1500ms window makes it the unambiguous target.
  b.client.send({ type: 'presence', v: 2, focused: true, visible: true, lastActiveAt: 20_000 });
  assert.ok(await waitFor(() => bridge.listBoards()[0]?.lastActiveAt === 20_000));
  const resolved = resolveTarget(bridge.listBoards());
  assert.equal(resolved.ok, true);
  assert.equal(resolved.board.tabId, 'tab-b');
  assert.equal(resolved.reason, 'focused');
});

test('upgrade rejects disallowed origins (403) and wrong paths (404); allowlisted origins connect', async (t) => {
  const bridge = await startBridge(t);
  assert.equal(await rejectedStatus(bridge.url, { origin: 'https://evil.example' }), 403);
  assert.equal(await rejectedStatus(bridge.url, { origin: 'http://localhost.evil.example' }), 403);
  assert.equal(
    await rejectedStatus(`ws://127.0.0.1:${bridge.port}/other`, { origin: 'http://localhost:4173' }),
    404,
  );

  // No Origin header (local tools/tests) is allowed.
  const noOrigin = await openClient(bridge.url);
  t.after(() => noOrigin.close());
  assert.equal(noOrigin.ws.readyState, WebSocket.OPEN);

  for (const origin of [
    'https://glint-f0h.pages.dev',
    'https://glintshot.github.io',
    'http://localhost:4173',
    'http://127.0.0.1:4173',
  ]) {
    const client = await openClient(bridge.url, { origin });
    assert.equal(client.ws.readyState, WebSocket.OPEN, origin);
    await client.close();
  }
});

test('GLINT_COPILOT_ORIGINS extends the origin allowlist', async (t) => {
  const bridge = await startBridge(t, {
    env: { GLINT_COPILOT_ORIGINS: 'https://preview.example, https://staging.example:8443' },
  });
  const allowed = await openClient(bridge.url, { origin: 'https://preview.example' });
  t.after(() => allowed.close());
  assert.equal(allowed.ws.readyState, WebSocket.OPEN);
  assert.equal(await rejectedStatus(bridge.url, { origin: 'https://staging.example:9999' }), 403);
  assert.equal(await rejectedStatus(bridge.url, { origin: 'https://evil.example' }), 403);
});

test('reconnecting with the same tabId replaces the old socket and keeps one row', async (t) => {
  const bridge = await startBridge(t);
  const first = await join(bridge, { tabId: 'tab-same', title: 'Old', lastActiveAt: 1000 });
  t.after(() => first.client.close());
  const pending = bridge.getEditorState('tab-same');
  const req = await first.client.next((msg) => msg.type === 'request');
  assert.equal(req.method, 'getEditorState');

  const second = await join(bridge, { tabId: 'tab-same', title: 'New', lastActiveAt: 2000, generation: 5 });
  t.after(() => second.client.close());

  const closed = await first.client.waitClose();
  assert.equal(closed.code, 1000);
  assert.equal(closed.reason, 'replaced by new connection');
  assert.deepEqual(await pending, {
    ok: false,
    error: 'board_disconnected',
    tabId: 'tab-same',
  });

  assert.equal(bridge.listBoards().length, 1);
  const row = bridge.listBoards()[0];
  assert.equal(row.title, 'New');
  assert.equal(row.lastActiveAt, 2000);
  assert.equal(row.generation, 5);

  // The replacement socket serves requests.
  const state = bridge.getState('tab-same');
  const req2 = await second.client.next((msg) => msg.type === 'request');
  second.client.send({ type: 'response', id: req2.id, result: { ok: true, generation: 5 } });
  assert.deepEqual(await state, { ok: true, generation: 5 });
});

test('bye removes the tab, resolves pending requests and closes the socket', async (t) => {
  const bridge = await startBridge(t);
  const { client } = await join(bridge, { tabId: 'tab-bye' });
  t.after(() => client.close());

  const pending = bridge.getEditorState('tab-bye');
  const req = await client.next((msg) => msg.type === 'request');
  assert.equal(req.method, 'getEditorState');
  client.send({ type: 'bye' });

  assert.deepEqual(await pending, { ok: false, error: 'board_disconnected', tabId: 'tab-bye' });
  const closed = await client.waitClose();
  assert.equal(closed.code, 1000);
  assert.equal(closed.reason, 'bye');
  assert.deepEqual(bridge.listBoards(), []);
  assert.deepEqual(await bridge.getState('tab-bye'), {
    ok: false,
    error: 'board_disconnected',
    tabId: 'tab-bye',
  });
});

test('hello requires protocol v2 and a tabId; malformed or pre-hello messages are ignored', async (t) => {
  const bridge = await startBridge(t);

  const old = await openClient(bridge.url);
  t.after(() => old.close());
  old.send(helloMessage({ v: 1 }));
  assert.equal((await old.waitClose()).code, 1002);

  const noId = await openClient(bridge.url);
  t.after(() => noId.close());
  noId.send(helloMessage({ tabId: '   ' }));
  assert.equal((await noId.waitClose()).code, 1002);

  const stray = await openClient(bridge.url);
  t.after(() => stray.close());
  stray.ws.send('not json');
  stray.send({ type: 'presence', focused: true });
  await new Promise((resolve) => setTimeout(resolve, 30));
  assert.deepEqual(bridge.listBoards(), []);

  stray.send(helloMessage({ tabId: 'tab-after-stray' }));
  const welcome = await stray.next((msg) => msg.type === 'welcome');
  assert.equal(welcome.v, 2);
  assert.equal(bridge.listBoards()[0].tabId, 'tab-after-stray');
});

test('bridge tries base..base+7 when the base port is taken', async (t) => {
  const first = await startBridge(t);
  if (first.port > 65528) return; // no room above this ephemeral port

  const second = await startCopilotBridge({
    port: first.port,
    log: () => {},
    unref: false,
  });
  t.after(() => second.stop());
  assert.equal(second.basePort, first.port);
  assert.ok(second.port >= first.port + 1 && second.port <= first.port + 7);
  assert.notEqual(second.port, first.port);

  const client = await openClient(second.url);
  t.after(() => client.close());
  client.send(helloMessage({ tabId: 'tab-second' }));
  await client.next((msg) => msg.type === 'welcome');
  assert.equal(second.listBoards().length, 1);
  assert.equal(first.listBoards().length, 0);
});

test('stop closes sockets, resolves pending requests and is idempotent', async (t) => {
  const bridge = await startBridge(t);
  const { client } = await join(bridge, { tabId: 'tab-stop' });
  t.after(() => client.close());
  const pending = bridge.getState('tab-stop');
  const req = await client.next((msg) => msg.type === 'request');
  assert.equal(req.method, 'getState');

  await bridge.stop();
  assert.deepEqual(await pending, {
    ok: false,
    error: 'bridge_stopped',
    tabId: 'tab-stop',
    method: 'getState',
  });
  await client.waitClose();
  await bridge.stop();
  assert.deepEqual(bridge.listBoards(), []);
  assert.deepEqual(await bridge.getState('tab-stop'), {
    ok: false,
    error: 'bridge_stopped',
    tabId: 'tab-stop',
    method: 'getState',
  });
});

test('lifecycle logs go through the injected logger (collectable on stderr)', async (t) => {
  const logs = [];
  const bridge = await startCopilotBridge({
    port: 0,
    unref: false,
    log: (line) => logs.push(line),
  });
  t.after(() => bridge.stop());
  assert.ok(logs.some((line) => line.includes(`copilot bridge listening on ${bridge.url}`)));
  await bridge.stop();
  assert.ok(logs.includes('copilot bridge stopped'));
});
