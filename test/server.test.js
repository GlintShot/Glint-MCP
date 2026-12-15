/**
 * End-to-end MCP tests: spawn the real stdio server and talk JSON-RPC to it.
 * No live device, CDP or Glint Web build is required.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import WebSocket from 'ws';
import { EDITOR_OPS, TOOL_NAMES } from '../src/tools.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const ENTRY = path.join(ROOT, 'src', 'index.js');
// Unreachable CDP endpoint so the fallback never touches a real Chrome.
const STUDIO_CDP = 'http://127.0.0.1:9';

async function startServer(t, env = {}) {
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [ENTRY],
    cwd: ROOT,
    // Ephemeral bridge port so test servers never collide on 9233.
    env: { GLINT_COPILOT_PORT: '0', ...env },
    stderr: 'pipe',
  });
  const client = new Client({ name: 'glint-mcp-test', version: '0.0.0' });
  await client.connect(transport);
  t.after(async () => {
    await client.close().catch(() => {});
  });
  return client;
}

async function tempDir(t, prefix) {
  const dir = await mkdtemp(path.join(os.tmpdir(), prefix));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

async function callText(client, name, args = {}) {
  const result = await client.callTool({ name, arguments: args });
  return { result, text: result.content?.[0]?.text ?? '' };
}

/** Real ws client for driving the spawned server's Copilot bridge. */
function openWs(url, options = {}) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url, options);
    const inbox = [];
    const waiters = [];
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
    ws.on('error', () => {});
    ws.once('open', () => {
      resolve({
        ws,
        send: (msg) => ws.send(JSON.stringify(msg)),
        next(predicate = () => true, timeoutMs = 3000) {
          const idx = inbox.findIndex(predicate);
          if (idx >= 0) return Promise.resolve(inbox.splice(idx, 1)[0]);
          return new Promise((res, rej) => {
            const entry = { predicate, resolve: res, timer: null };
            entry.timer = setTimeout(() => {
              const i = waiters.indexOf(entry);
              if (i >= 0) waiters.splice(i, 1);
              rej(new Error('timed out waiting for Copilot bridge request'));
            }, timeoutMs);
            waiters.push(entry);
          });
        },
        close() {
          try {
            ws.close();
          } catch {
            /* already closed */
          }
        },
        terminate() {
          ws.terminate();
        },
      });
    });
    ws.once('error', reject);
  });
}

function helloMessage(overrides = {}) {
  return {
    type: 'hello',
    v: 2,
    tabId: 'tab-e2e',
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

/** First list_boards returns the ephemeral bridge URL; connect a fake Studio tab. */
async function joinStudioBridge(t, client, overrides = {}) {
  const listed = JSON.parse(
    (await callText(client, 'glint_editor_list_boards', { cdpUrl: STUDIO_CDP })).text,
  );
  assert.equal(listed.bridge.running, true, listed.tip);
  const ws = await openWs(listed.bridge.url, { origin: 'http://localhost:4173' });
  t.after(() => ws.close());
  ws.send(helloMessage(overrides));
  const welcome = await ws.next((msg) => msg.type === 'welcome');
  assert.deepEqual(welcome, { type: 'welcome', v: 2, server: 'glint-mcp' });
  return { ws, listed };
}

const FAKE_RENDER = `
import { readFile, writeFile } from 'node:fs/promises';
const argv = process.argv.slice(2);
const arg = (name) => argv[argv.indexOf(\`--\${name}\`) + 1];
const design = JSON.parse(await readFile(arg('design'), 'utf8'));
const out = arg('out');
if (design.template === 'fail-render') {
  console.error('Render failed: simulated');
  process.exit(1);
}
await writeFile(out, 'zip-bytes');
await writeFile(\`\${out}.meta.json\`, JSON.stringify({
  argv,
  design,
  screenshotsArg: arg('screenshots'),
  designArg: arg('design'),
}, null, 2));
console.log('  rendered Frame_1.png (1080x1920)');
console.log(\`Wrote \${out} (1 files, template=\${design.template})\`);
if (argv.includes('--json')) {
  console.log(JSON.stringify({
    ok: true,
    out,
    count: 1,
    template: design.template,
    canvas: { w: 1080, h: 1920 },
    slides: ['Frame_1'],
  }, null, 2));
}
`;

const FAKE_EXPORT = `
import { writeFile } from 'node:fs/promises';
const argv = process.argv.slice(2);
const arg = (name) => argv[argv.indexOf(\`--\${name}\`) + 1];
const out = arg('out');
if (arg('template') === 'fail-export') {
  console.error('Export failed: simulated');
  process.exit(1);
}
await writeFile(out, 'zip-bytes');
await writeFile(\`\${out}.meta.json\`, JSON.stringify({ argv }, null, 2));
console.log(\`Wrote \${out} (2 files, template=\${arg('template')})\`);
if (argv.includes('--json')) {
  console.log(JSON.stringify({ ok: true, out, count: 2, templateId: arg('template') }, null, 2));
}
`;

test('MCP server lists the 19 registered tools with valid schemas', async (t) => {
  const client = await startServer(t);
  const { tools } = await client.listTools();
  const names = tools.map((tool) => tool.name);

  assert.equal(names.length, 19);
  assert.deepEqual([...names].sort(), [...TOOL_NAMES].sort());
  for (const tool of tools) {
    assert.ok(tool.description && tool.description.length > 10, `${tool.name} has a description`);
    assert.equal(tool.inputSchema?.type, 'object', `${tool.name} has an object schema`);
  }

  const dispatch = tools.find((tool) => tool.name === 'glint_editor_dispatch');
  assert.deepEqual(dispatch.inputSchema.properties.op.enum, EDITOR_OPS);
  assert.deepEqual(dispatch.inputSchema.required, ['op']);

  const editorTools = [
    'glint_editor_list_boards',
    'glint_editor_state',
    'glint_editor_dispatch',
    'glint_editor_board_pass',
  ];
  for (const name of editorTools) {
    const tool = tools.find((item) => item.name === name);
    assert.equal(tool.inputSchema.properties.pairCode, undefined, `${name} has no pairCode`);
    assert.equal(tool.inputSchema.properties.tabId?.type, 'string', `${name} has optional tabId`);
    assert.equal(tool.inputSchema.properties.cdpUrl?.type, 'string', `${name} keeps optional cdpUrl`);
    assert.match(tool.description, /auto-target/i, `${name} teaches auto-target`);
    assert.ok(!tool.inputSchema.required?.includes('tabId'), `${name} tabId is optional`);
    assert.ok(!tool.inputSchema.required?.includes('cdpUrl'), `${name} cdpUrl is optional`);
  }
  for (const name of ['glint_editor_list_boards', 'glint_editor_state', 'glint_editor_board_pass']) {
    const tool = tools.find((item) => item.name === name);
    assert.deepEqual(tool.inputSchema.required ?? [], [], `${name} requires no args`);
  }
});

test('glint_ecosystem_info reports tools, Copilot bridge, guidance and resolved paths', async (t) => {
  const client = await startServer(t);
  const { result, text } = await callText(client, 'glint_ecosystem_info');
  assert.ok(!result.isError);
  const info = JSON.parse(text);

  assert.deepEqual(info.tools, TOOL_NAMES);
  assert.equal(info.tools.length, 19);
  assert.ok(info.captureRoot.endsWith(`${path.sep}Glint-Capture`), info.captureRoot);
  assert.ok(info.bridgeRoot.endsWith(`${path.sep}Glint-Bridge`), info.bridgeRoot);
  assert.ok(info.webRoot.endsWith(`${path.sep}Glint-Web`), info.webRoot);
  assert.equal(info.webBase, 'http://127.0.0.1:4173');
  assert.match(info.cdpUrl, /127\.0\.0\.1:9222/);
  assert.ok(info.goldenPath.endsWith(path.join('Glint-Docs', 'guides', 'golden-path.md')));
  assert.ok(info.smoke.endsWith(path.join('Glint-Docs', 'guides', 'smoke-checklist.md')));

  // Copilot bridge info (ephemeral port because tests set GLINT_COPILOT_PORT=0).
  assert.equal(info.copilotBridge.running, true);
  assert.equal(info.copilotBridge.basePort, 0);
  assert.ok(info.copilotBridge.port > 0);
  assert.deepEqual(info.copilotBridge.range, [0, 7]);
  assert.equal(
    info.copilotBridge.url,
    `ws://127.0.0.1:${info.copilotBridge.port}/copilot`,
  );

  // pair-code pairing is gone; auto-target guidance replaces it.
  assert.equal(info.tipPair, undefined);
  assert.equal(info.tipCdp, undefined);
  assert.ok(info.tipCopilot.includes('Allow agent'));
  assert.ok(info.tipCopilot.includes(info.copilotBridge.url));
  assert.ok(info.tipCopilot.includes('remote-debugging-port=9222'));
  assert.match(info.decisionGuide.copilot, /Allow agent/);
  assert.match(info.decisionGuide.copilot, /auto-target/);
  assert.match(info.decisionGuide.copilot, /No board code/);
  assert.ok(info.decisionGuide.copilot.includes(info.copilotBridge.url));
  assert.doesNotMatch(info.decisionGuide.copilot, /pairCode|share board code/i);
  assert.match(info.agentNote, /auto-targets/);
  assert.match(info.agentNote, /no board code/);
});

test('glint_validate_session validates real folders through MCP', async (t) => {
  const client = await startServer(t);
  const dir = await tempDir(t, 'glint-mcp-session-');
  await writeFile(path.join(dir, 'shot1.png'), 'png');

  await writeFile(
    path.join(dir, 'session.json'),
    JSON.stringify({ screens: ['shot1.png'], version: '1.0', store: 'play/phone' }),
  );
  let res = await callText(client, 'glint_validate_session', { sessionDir: dir });
  assert.ok(!res.result.isError, res.text);
  let parsed = JSON.parse(res.text);
  assert.equal(parsed.ok, true);
  assert.equal(parsed.screenCount, 1);
  assert.equal(parsed.resolved, 1);
  assert.deepEqual(parsed.errors, []);

  await writeFile(
    path.join(dir, 'session.json'),
    JSON.stringify({ screens: ['shot1.png', 'missing.png'], version: '1.0' }),
  );
  res = await callText(client, 'glint_validate_session', { sessionDir: dir });
  assert.equal(res.result.isError, true);
  parsed = JSON.parse(res.text);
  assert.equal(parsed.ok, false);
  assert.deepEqual(parsed.errors, ['missing file: missing.png']);

  const emptyDir = await tempDir(t, 'glint-mcp-empty-');
  res = await callText(client, 'glint_validate_session', { sessionDir: emptyDir });
  assert.equal(res.result.isError, true);
  parsed = JSON.parse(res.text);
  assert.equal(parsed.ok, false);
  assert.match(parsed.errors[0], /cannot read session\.json/);
});

test('glint_editor_* report no_board without WS tabs or CDP; list_boards stays ok', async (t) => {
  const client = await startServer(t);

  const list = await callText(client, 'glint_editor_list_boards', { cdpUrl: STUDIO_CDP });
  assert.ok(!list.result.isError, list.text);
  const listed = JSON.parse(list.text);
  assert.equal(listed.ok, true);
  assert.equal(listed.transport, 'none');
  assert.deepEqual(listed.boards, []);
  assert.equal(listed.target, null);
  assert.equal(listed.bridge.running, true);
  assert.equal(listed.bridge.basePort, 0);
  assert.ok(listed.bridge.port > 0);
  assert.deepEqual(listed.bridge.range, [0, 7]);
  assert.equal(listed.bridge.url, `ws://127.0.0.1:${listed.bridge.port}/copilot`);
  assert.match(listed.tip, /Allow agent/);
  assert.ok(listed.tip.includes(listed.bridge.url));
  assert.match(listed.tip, /remote-debugging-port=9222/);

  const state = await callText(client, 'glint_editor_state', { cdpUrl: STUDIO_CDP });
  assert.equal(state.result.isError, true);
  const stateInfo = JSON.parse(state.text);
  assert.equal(stateInfo.ok, false);
  assert.equal(stateInfo.error, 'no_board');
  assert.deepEqual(stateInfo.boards, []);
  assert.equal(stateInfo.transport, 'none');
  assert.match(stateInfo.tip, /Allow agent/);

  const missing = await callText(client, 'glint_editor_state', {
    tabId: ' tab-missing ',
    cdpUrl: STUDIO_CDP,
  });
  assert.equal(missing.result.isError, true);
  const missingInfo = JSON.parse(missing.text);
  assert.equal(missingInfo.ok, false);
  assert.equal(missingInfo.error, 'board_not_found');
  assert.equal(missingInfo.tabId, 'tab-missing');
  assert.deepEqual(missingInfo.boards, []);
  assert.match(missingInfo.tip, /omit tabId/);

  const dispatch = await callText(client, 'glint_editor_dispatch', {
    op: 'selectFrame',
    cdpUrl: STUDIO_CDP,
  });
  assert.equal(dispatch.result.isError, true);
  assert.equal(JSON.parse(dispatch.text).error, 'no_board');

  const pass = await callText(client, 'glint_editor_board_pass', { cdpUrl: STUDIO_CDP });
  assert.equal(pass.result.isError, true);
  assert.equal(JSON.parse(pass.text).error, 'no_board');
});

test('glint_editor_* auto-target a connected WS tab and return page results', async (t) => {
  const client = await startServer(t);
  const { ws } = await joinStudioBridge(t, client, { tabId: 'tab-e2e', title: 'Glint Studio' });

  const listed = JSON.parse(
    (await callText(client, 'glint_editor_list_boards', { cdpUrl: STUDIO_CDP })).text,
  );
  assert.equal(listed.transport, 'ws');
  assert.equal(listed.boards.length, 1);
  assert.equal(listed.boards[0].transport, 'ws');
  assert.equal(listed.boards[0].tabId, 'tab-e2e');
  // Single connected tab -> only_board (even though it is focused+visible).
  assert.deepEqual(listed.target, { tabId: 'tab-e2e', title: 'Glint Studio', reason: 'only_board' });
  assert.equal(listed.tip, undefined);

  // glint_editor_state -> getEditorState
  const stateCall = callText(client, 'glint_editor_state', {});
  const stateReq = await ws.next((msg) => msg.type === 'request');
  assert.equal(stateReq.method, 'getEditorState');
  assert.deepEqual(stateReq.params, {});
  ws.send({
    type: 'response',
    id: stateReq.id,
    result: {
      ok: true,
      state: { frames: [{ index: 0 }], activeFrame: 0 },
      generation: 4,
      enabled: true,
      paused: false,
      tabId: 'tab-e2e',
    },
  });
  const stateRes = await stateCall;
  assert.ok(!stateRes.result.isError, stateRes.text);
  const state = JSON.parse(stateRes.text);
  assert.equal(state.ok, true);
  assert.equal(state.tabId, 'tab-e2e');
  assert.deepEqual(state.target, {
    tabId: 'tab-e2e',
    title: 'Glint Studio',
    reason: 'only_board',
    transport: 'ws',
    paused: false,
    focused: true,
    visible: true,
  });
  assert.deepEqual(state.state, { frames: [{ index: 0 }], activeFrame: 0 });
  assert.equal(state.generation, 4);
  assert.equal(state.enabled, true);
  assert.equal(state.paused, false);

  // glint_editor_dispatch -> dispatch (only op required)
  const dispatchCall = callText(client, 'glint_editor_dispatch', {
    op: 'selectFrame',
    args: { frameIndex: 1 },
    paceMs: 25,
  });
  const dispatchReq = await ws.next((msg) => msg.type === 'request' && msg.method === 'dispatch');
  assert.deepEqual(dispatchReq.params, {
    op: 'selectFrame',
    args: { frameIndex: 1 },
    present: true,
    paceMs: 25,
  });
  ws.send({
    type: 'response',
    id: dispatchReq.id,
    result: { ok: true, generation: 5, frameIndex: 1 },
  });
  const dispatchRes = await dispatchCall;
  assert.ok(!dispatchRes.result.isError, dispatchRes.text);
  const dispatched = JSON.parse(dispatchRes.text);
  assert.equal(dispatched.ok, true);
  assert.equal(dispatched.generation, 5);
  assert.equal(dispatched.frameIndex, 1);
  assert.equal(dispatched.target.reason, 'only_board');
  assert.equal(dispatched.target.transport, 'ws');

  // glint_editor_board_pass -> boardPass
  const passCall = callText(client, 'glint_editor_board_pass', { sourceIndex: 0, paceMs: 10 });
  const passReq = await ws.next((msg) => msg.type === 'request' && msg.method === 'boardPass');
  assert.deepEqual(passReq.params, { sourceIndex: 0, paceMs: 10 });
  ws.send({
    type: 'response',
    id: passReq.id,
    result: { ok: true, generation: 6, frames: 3 },
  });
  const passRes = await passCall;
  assert.ok(!passRes.result.isError, passRes.text);
  const passed = JSON.parse(passRes.text);
  assert.equal(passed.ok, true);
  assert.equal(passed.frames, 3);
  assert.equal(passed.target.reason, 'only_board');

  // Page-level ok:false keeps the page payload plus tabId/target and sets isError.
  const pausedCall = callText(client, 'glint_editor_dispatch', {
    op: 'selectFrame',
    args: { frameIndex: 0 },
  });
  const pausedReq = await ws.next((msg) => msg.type === 'request' && msg.method === 'dispatch');
  ws.send({
    type: 'response',
    id: pausedReq.id,
    result: { ok: false, error: 'paused', generation: 6 },
  });
  const pausedRes = await pausedCall;
  assert.equal(pausedRes.result.isError, true);
  const paused = JSON.parse(pausedRes.text);
  assert.equal(paused.ok, false);
  assert.equal(paused.error, 'paused');
  assert.equal(paused.generation, 6);
  assert.equal(paused.tabId, 'tab-e2e');
  assert.equal(paused.target.tabId, 'tab-e2e');
  assert.equal(paused.target.reason, 'only_board');
  assert.match(paused.tip, /resume/i);

  // Presence updates flow through to the board listing and target.
  ws.send({
    type: 'presence',
    v: 2,
    focused: false,
    visible: false,
    paused: false,
    lastActiveAt: 11_000,
    generation: 6,
    title: 'Renamed Studio',
  });
  let renamed;
  for (let i = 0; i < 40; i += 1) {
    renamed = JSON.parse(
      (await callText(client, 'glint_editor_list_boards', { cdpUrl: STUDIO_CDP })).text,
    );
    if (renamed.boards[0]?.title === 'Renamed Studio') break;
    await new Promise((resolve) => setTimeout(resolve, 15));
  }
  assert.equal(renamed.transport, 'ws');
  assert.equal(renamed.boards[0].title, 'Renamed Studio');
  assert.equal(renamed.boards[0].focused, false);
  assert.deepEqual(renamed.target, {
    tabId: 'tab-e2e',
    title: 'Renamed Studio',
    reason: 'only_board',
  });
});

test('glint_editor_* surface ambiguous_board and honor explicit tabId over WS', async (t) => {
  const client = await startServer(t);
  const { ws: wsA } = await joinStudioBridge(t, client, {
    tabId: 'tab-a',
    title: 'Studio A',
    lastActiveAt: 10_000,
  });
  assert.equal(wsA.ws.readyState, WebSocket.OPEN);

  const bridge = JSON.parse(
    (await callText(client, 'glint_editor_list_boards', { cdpUrl: STUDIO_CDP })).text,
  ).bridge;
  const wsB = await openWs(bridge.url, { origin: 'http://localhost:4173' });
  t.after(() => wsB.close());
  wsB.send(helloMessage({ tabId: 'tab-b', title: 'Studio B', lastActiveAt: 9500 }));
  await wsB.next((msg) => msg.type === 'welcome');

  const listed = JSON.parse(
    (await callText(client, 'glint_editor_list_boards', { cdpUrl: STUDIO_CDP })).text,
  );
  assert.equal(listed.transport, 'ws');
  assert.deepEqual(listed.boards.map((row) => row.tabId), ['tab-a', 'tab-b']);
  assert.equal(listed.target.ambiguous, true);
  assert.deepEqual(listed.target.candidates.map((row) => row.tabId), ['tab-a', 'tab-b']);
  assert.match(listed.tip, /Ask the user/);

  const ambiguousCall = await callText(client, 'glint_editor_state', {});
  assert.equal(ambiguousCall.result.isError, true);
  const ambiguous = JSON.parse(ambiguousCall.text);
  assert.equal(ambiguous.ok, false);
  assert.equal(ambiguous.error, 'ambiguous_board');
  assert.equal(ambiguous.transport, 'ws');
  assert.deepEqual(ambiguous.candidates.map((row) => row.tabId), ['tab-a', 'tab-b']);
  assert.deepEqual(ambiguous.boards.map((row) => row.tabId), ['tab-a', 'tab-b']);
  assert.match(ambiguous.tip, /Ask the user/);

  // Explicit tabId (case-insensitive trim) pins tab-b.
  const pinnedCall = callText(client, 'glint_editor_state', { tabId: ' TAB-B ' });
  const pinnedReq = await wsB.next((msg) => msg.type === 'request');
  assert.equal(pinnedReq.method, 'getEditorState');
  wsB.send({
    type: 'response',
    id: pinnedReq.id,
    result: { ok: true, state: { frames: [] }, generation: 2, tabId: 'tab-b' },
  });
  const pinned = JSON.parse((await pinnedCall).text);
  assert.equal(pinned.ok, true);
  assert.equal(pinned.tabId, 'tab-b');
  assert.equal(pinned.target.reason, 'explicit');
  assert.equal(pinned.target.title, 'Studio B');

  // Newer activity resolves the ambiguity in favor of tab-b.
  wsB.send({ type: 'presence', v: 2, focused: true, visible: true, lastActiveAt: 20_000 });
  let resolved;
  for (let i = 0; i < 40; i += 1) {
    resolved = JSON.parse(
      (await callText(client, 'glint_editor_list_boards', { cdpUrl: STUDIO_CDP })).text,
    );
    if (resolved.target?.tabId === 'tab-b') break;
    await new Promise((resolve) => setTimeout(resolve, 15));
  }
  assert.deepEqual(resolved.target, { tabId: 'tab-b', title: 'Studio B', reason: 'focused' });
});

test('glint_editor_state reports timeout and disconnect from the WS bridge', async (t) => {
  const client = await startServer(t, { GLINT_COPILOT_STATE_TIMEOUT_MS: '120' });
  const { ws } = await joinStudioBridge(t, client, { tabId: 'tab-timeout' });

  const timeoutCall = callText(client, 'glint_editor_state', {});
  const timeoutReq = await ws.next((msg) => msg.type === 'request');
  assert.equal(timeoutReq.method, 'getEditorState');
  const timeoutRes = await timeoutCall;
  assert.equal(timeoutRes.result.isError, true);
  const timedOut = JSON.parse(timeoutRes.text);
  assert.equal(timedOut.ok, false);
  assert.equal(timedOut.error, 'timeout');
  assert.equal(timedOut.tabId, 'tab-timeout');
  assert.equal(timedOut.method, 'getEditorState');
  assert.equal(timedOut.target.tabId, 'tab-timeout');
  assert.equal(timedOut.target.transport, 'ws');
  assert.match(timedOut.tip, /did not answer in time/);

  const dropCall = callText(client, 'glint_editor_state', {});
  const dropReq = await ws.next((msg) => msg.type === 'request');
  assert.equal(dropReq.method, 'getEditorState');
  assert.notEqual(dropReq.id, timeoutReq.id);
  ws.terminate();
  const dropRes = await dropCall;
  assert.equal(dropRes.result.isError, true);
  const dropped = JSON.parse(dropRes.text);
  assert.equal(dropped.ok, false);
  assert.equal(dropped.error, 'board_disconnected');
  assert.equal(dropped.tabId, 'tab-timeout');
  assert.equal(dropped.target.tabId, 'tab-timeout');
  assert.match(dropped.tip, /disconnected/);

  // The tab is gone after the disconnect.
  const listed = JSON.parse(
    (await callText(client, 'glint_editor_list_boards', { cdpUrl: STUDIO_CDP })).text,
  );
  assert.equal(listed.transport, 'none');
  assert.deepEqual(listed.boards, []);
});

test('MCP server stops the Copilot bridge on client close and exits cleanly', async (t) => {
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [ENTRY],
    cwd: ROOT,
    env: { GLINT_COPILOT_PORT: '0' },
    stderr: 'pipe',
  });
  let stderr = '';
  transport.stderr?.on('data', (chunk) => {
    stderr += String(chunk);
  });
  const client = new Client({ name: 'glint-mcp-exit-test', version: '0.0.0' });
  await client.connect(transport);
  t.after(async () => {
    await client.close().catch(() => {});
  });

  const listed = JSON.parse(
    (await callText(client, 'glint_editor_list_boards', { cdpUrl: STUDIO_CDP })).text,
  );
  assert.equal(listed.bridge.running, true);
  assert.ok(listed.bridge.port > 0);
  assert.match(stderr, /copilot bridge listening on ws:\/\/127\.0\.0\.1:\d+\/copilot/);

  const startedAt = Date.now();
  await client.close();
  const elapsed = Date.now() - startedAt;
  assert.ok(elapsed < 1800, `client.close() took ${elapsed}ms (bridge did not unref/stop?)`);

  // stderr may flush a tick after the child closes.
  const deadline = Date.now() + 1000;
  while (!stderr.includes('copilot bridge stopped') && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  assert.match(stderr, /copilot bridge stopped/);
});

test('glint_init reports a structured failure when glint and dart are unavailable', async (t) => {
  const emptyPath = await tempDir(t, 'glint-mcp-path-');
  const appDir = await tempDir(t, 'glint-mcp-app-');
  const client = await startServer(t, { PATH: emptyPath });

  const { result, text } = await callText(client, 'glint_init', { appDir });
  assert.equal(result.isError, true);
  const parsed = JSON.parse(text);
  assert.equal(parsed.ok, false);
  assert.equal(parsed.via, 'dart run');
  assert.ok(Array.isArray(parsed.attempts) && parsed.attempts.length >= 1, text);
  assert.equal(parsed.attempts[0].via, 'glint');
  assert.match(parsed.tip, /dart pub global activate/);
  assert.deepEqual(await readdir(appDir), []);
});

test('Bridge tools surface a clear error when GLINT_PYTHON is unusable', async (t) => {
  const webRoot = await tempDir(t, 'glint-mcp-web-');
  const missingPython = path.join(webRoot, 'no-such-python', 'python.exe');
  const client = await startServer(t, {
    GLINT_WEB_ROOT: webRoot,
    GLINT_PYTHON: missingPython,
  });

  const hierarchy = await callText(client, 'glint_bridge_hierarchy', {});
  assert.equal(hierarchy.result.isError, true);
  assert.match(hierarchy.text, /GLINT_PYTHON is set to/);
  assert.match(hierarchy.text, /not a working Python 3 interpreter/);
  assert.match(hierarchy.text, /Install Python 3 or set GLINT_PYTHON/);

  const crawl = await callText(client, 'glint_bridge_crawl', { target: 'com.example.missing' });
  assert.equal(crawl.result.isError, true);
  const parsed = JSON.parse(crawl.text);
  assert.equal(parsed.ok, false);
  assert.equal(parsed.error, 'python_unavailable');
  assert.match(parsed.message, /GLINT_PYTHON is set to/);
  assert.match(parsed.next, /set GLINT_PYTHON/);
});

test('glint_render builds the render command, parses metadata and reports failures', async (t) => {
  const webRoot = await tempDir(t, 'glint-mcp-web-');
  await mkdir(path.join(webRoot, 'scripts'), { recursive: true });
  await writeFile(path.join(webRoot, 'scripts', 'render.mjs'), FAKE_RENDER);
  const client = await startServer(t, { GLINT_WEB_ROOT: webRoot });

  const shotsDir = await tempDir(t, 'glint-mcp-shots-');
  const shotA = path.join(shotsDir, 'a.png');
  await writeFile(shotA, 'png');
  const otherDir = await tempDir(t, 'glint-mcp-shots-other-');
  const shotB = path.join(otherDir, 'b.png');
  await writeFile(shotB, 'png');

  const out = path.join(webRoot, 'out-render.zip');
  const relativeShot = path.relative(ROOT, shotA);
  const res = await callText(client, 'glint_render', {
    design: {
      template: 'blink-play',
      screenshots: [relativeShot, shotB],
      overrides: { slides: { 0: { headline: 'Hello', scale: 0.9 } } },
      store: 'play/phone',
    },
    out,
  });
  assert.ok(!res.result.isError, res.text);
  const parsed = JSON.parse(res.text);
  assert.equal(parsed.ok, true);
  assert.equal(parsed.out, out);
  assert.equal(parsed.template, 'blink-play');
  assert.equal(parsed.slideCount, 1);
  assert.deepEqual(parsed.canvas, { w: 1080, h: 1920 });

  const meta = JSON.parse(await readFile(`${out}.meta.json`, 'utf8'));
  assert.deepEqual(meta.design.screenshots, [shotA, shotB]);
  assert.equal(meta.screenshotsArg, shotsDir);
  assert.equal(meta.design.template, 'blink-play');
  assert.deepEqual(meta.design.overrides, { slides: { 0: { headline: 'Hello', scale: 0.9 } } });
  assert.equal(meta.design.store, 'play/phone');
  assert.ok(meta.designArg.startsWith(path.join(webRoot, '.glint-render')));
  assert.equal(meta.argv[meta.argv.indexOf('--out') + 1], out);
  assert.ok(meta.argv.includes('--json'));
  const savedDesign = JSON.parse(await readFile(meta.designArg, 'utf8'));
  assert.deepEqual(savedDesign, meta.design);

  const failRes = await callText(client, 'glint_render', {
    design: { template: 'fail-render', screenshots: [shotA] },
    out: path.join(webRoot, 'fail-render.zip'),
  });
  assert.equal(failRes.result.isError, true);
  const failed = JSON.parse(failRes.text);
  assert.equal(failed.ok, false);
  assert.match(failed.stderr, /simulated/);
  assert.match(failed.tip, /@napi-rs\/canvas/);
});

test('glint_export passes session/template/layout/locale/app/base and parses metadata', async (t) => {
  const webRoot = await tempDir(t, 'glint-mcp-web-');
  await mkdir(path.join(webRoot, 'scripts'), { recursive: true });
  await writeFile(path.join(webRoot, 'scripts', 'headless-export.mjs'), FAKE_EXPORT);
  const client = await startServer(t, { GLINT_WEB_ROOT: webRoot });

  const sessionDir = await tempDir(t, 'glint-mcp-export-session-');
  await writeFile(path.join(sessionDir, 'session.json'), JSON.stringify({ version: '1.0', screens: ['a.png'] }));
  await writeFile(path.join(sessionDir, 'a.png'), 'png');

  const out = path.join(webRoot, 'out-export.zip');
  const res = await callText(client, 'glint_export', {
    sessionDir,
    template: 'mint-tags-play',
    out,
    layout: 'fastlane',
    locale: 'de-DE',
    app: 'MyApp',
  });
  assert.ok(!res.result.isError, res.text);
  const parsed = JSON.parse(res.text);
  assert.equal(parsed.ok, true);
  assert.equal(parsed.out, out);
  assert.equal(parsed.count, 2);
  assert.equal(parsed.template, 'mint-tags-play');

  const meta = JSON.parse(await readFile(`${out}.meta.json`, 'utf8'));
  const argv = meta.argv;
  const valueAfter = (flag) => argv[argv.indexOf(flag) + 1];
  assert.equal(valueAfter('--session'), sessionDir);
  assert.equal(valueAfter('--template'), 'mint-tags-play');
  assert.equal(valueAfter('--out'), out);
  assert.equal(valueAfter('--layout'), 'fastlane');
  assert.equal(valueAfter('--locale'), 'de-DE');
  assert.equal(valueAfter('--app'), 'MyApp');
  assert.equal(valueAfter('--base'), 'http://127.0.0.1:4173');
  assert.ok(argv.includes('--json'));

  const failRes = await callText(client, 'glint_export', {
    sessionDir,
    template: 'fail-export',
    out: path.join(webRoot, 'fail-export.zip'),
  });
  assert.equal(failRes.result.isError, true);
  const failed = JSON.parse(failRes.text);
  assert.equal(failed.ok, false);
  assert.match(failed.stderr, /simulated/);
  assert.match(failed.tip, /npm run preview/);
});
