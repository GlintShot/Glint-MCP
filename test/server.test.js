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
import { EDITOR_OPS, TOOL_NAMES } from '../src/tools.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const ENTRY = path.join(ROOT, 'src', 'index.js');

async function startServer(t, env = {}) {
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [ENTRY],
    cwd: ROOT,
    env,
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
  assert.deepEqual(dispatch.inputSchema.required, ['pairCode', 'op']);
});

test('glint_ecosystem_info reports matching tools and resolved paths', async (t) => {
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

test('glint_editor_state rejects a bad pair code without needing CDP', async (t) => {
  const client = await startServer(t);
  const { result, text } = await callText(client, 'glint_editor_state', { pairCode: 'x' });
  assert.equal(result.isError, true);
  const parsed = JSON.parse(text);
  assert.equal(parsed.ok, false);
  assert.equal(parsed.error, 'bad_pair_code');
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
