import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import {
  EXPORT_TIMEOUT_MS,
  RENDER_TIMEOUT_MS,
  buildExportInvocation,
  buildRenderInvocation,
  parseTrailingJson,
} from '../src/render.js';

test('parseTrailingJson reads the pretty-printed --json block after log lines', () => {
  const stdout = [
    '  rendered Frame_1.png (1080x1920)',
    '  rendered Frame_2.png (1080x1920)',
    'Wrote out.zip (2 files, template=blink-play)',
    '{',
    '  "ok": true,',
    '  "out": "out.zip",',
    '  "count": 2,',
    '  "template": "blink-play",',
    '  "canvas": {',
    '    "w": 1080,',
    '    "h": 1920',
    '  },',
    '  "slides": ["slide-1", "slide-2"]',
    '}',
    '',
  ].join('\r\n');
  assert.deepEqual(parseTrailingJson(stdout), {
    ok: true,
    out: 'out.zip',
    count: 2,
    template: 'blink-play',
    canvas: { w: 1080, h: 1920 },
    slides: ['slide-1', 'slide-2'],
  });
});

test('parseTrailingJson handles single-line JSON and ignores non-JSON braces', () => {
  assert.deepEqual(
    parseTrailingJson('Wrote out.zip\n{"ok":true,"count":1}\n'),
    { ok: true, count: 1 },
  );
  assert.deepEqual(
    parseTrailingJson('{ not json }\nWrote out.zip\n{"ok":true,"count":3}\n'),
    { ok: true, count: 3 },
  );
});

test('parseTrailingJson returns null when no JSON object is present', () => {
  assert.equal(parseTrailingJson(''), null);
  assert.equal(parseTrailingJson(undefined), null);
  assert.equal(parseTrailingJson('rendered Frame_1.png\nWrote out.zip\n'), null);
  assert.equal(parseTrailingJson('{"ok": true, "truncated": '), null);
  assert.equal(parseTrailingJson('[1,2,3]'), null);
});

test('buildRenderInvocation resolves screenshots, out path and render.mjs arguments', () => {
  const cwd = path.resolve('/work');
  const webRoot = path.resolve('/web');
  const designPath = path.join(webRoot, '.glint-render', 'design-1.json');
  const design = {
    template: 'blink-play',
    screenshots: ['shots/a.png', 'shots/b.png'],
    overrides: { slides: { 0: { headline: 'Hello' } } },
    store: 'play/phone',
  };

  const invocation = buildRenderInvocation({ design, designPath, out: 'dist/out.zip', webRoot, cwd });

  const absA = path.resolve(cwd, 'shots/a.png');
  const absB = path.resolve(cwd, 'shots/b.png');
  assert.deepEqual(invocation.design.screenshots, [absA, absB]);
  assert.equal(invocation.design.template, 'blink-play');
  assert.deepEqual(invocation.design.overrides, design.overrides);
  assert.equal(invocation.screenshotsDir, path.dirname(absA));
  assert.equal(invocation.outPath, path.resolve(cwd, 'dist/out.zip'));
  assert.deepEqual(invocation.args, [
    path.join(webRoot, 'scripts', 'render.mjs'),
    '--design', designPath,
    '--screenshots', path.dirname(absA),
    '--out', path.resolve(cwd, 'dist/out.zip'),
    '--json',
  ]);
});

test('buildRenderInvocation handles absolute and mixed-folder screenshots plus empty lists', () => {
  const cwd = path.resolve('/work');
  const webRoot = path.resolve('/web');
  const absShot = path.resolve('/elsewhere/a.png');

  const mixed = buildRenderInvocation({
    design: { template: 't', screenshots: [absShot, 'rel/b.png', '', 42] },
    designPath: '/design.json',
    out: 'out.zip',
    webRoot,
    cwd,
  });
  assert.deepEqual(mixed.design.screenshots, [absShot, path.resolve(cwd, 'rel/b.png')]);
  assert.equal(mixed.screenshotsDir, path.dirname(absShot));

  const empty = buildRenderInvocation({
    design: { template: 't' },
    designPath: '/design.json',
    out: 'out.zip',
    webRoot,
    cwd,
  });
  assert.deepEqual(empty.design.screenshots, []);
  assert.equal(empty.screenshotsDir, cwd);
  assert.equal(empty.args[4], cwd);
});

test('buildExportInvocation builds headless-export.mjs arguments with defaults', () => {
  const cwd = path.resolve('/work');
  const webRoot = path.resolve('/web');

  const invocation = buildExportInvocation({
    sessionDir: 'sessions/app',
    webRoot,
    cwd,
  });

  assert.equal(invocation.outPath, path.resolve(cwd, 'glint.zip'));
  assert.deepEqual(invocation.args, [
    path.join(webRoot, 'scripts', 'headless-export.mjs'),
    '--session', path.resolve(cwd, 'sessions/app'),
    '--template', 'blink-play',
    '--out', path.resolve(cwd, 'glint.zip'),
    '--layout', 'flat',
    '--locale', 'en-US',
    '--app', 'glint',
    '--base', 'http://127.0.0.1:4173',
    '--json',
  ]);
});

test('buildExportInvocation passes explicit layout, locale, app, base and absolute out', () => {
  const cwd = path.resolve('/work');
  const webRoot = path.resolve('/web');
  const out = path.resolve('/tmp/custom.zip');
  const invocation = buildExportInvocation({
    sessionDir: '/abs/session',
    template: 'mint-tags-play',
    out,
    layout: 'fastlane',
    locale: 'de-DE',
    app: 'MyApp',
    base: 'http://127.0.0.1:4173/',
    webRoot,
    cwd,
  });
  const a = invocation.args;
  assert.equal(a[a.indexOf('--session') + 1], path.resolve('/abs/session'));
  assert.equal(a[a.indexOf('--template') + 1], 'mint-tags-play');
  assert.equal(a[a.indexOf('--out') + 1], out);
  assert.equal(a[a.indexOf('--layout') + 1], 'fastlane');
  assert.equal(a[a.indexOf('--locale') + 1], 'de-DE');
  assert.equal(a[a.indexOf('--app') + 1], 'MyApp');
  assert.equal(a[a.indexOf('--base') + 1], 'http://127.0.0.1:4173/');
  assert.equal(a[a.length - 1], '--json');
  assert.ok(a.includes(path.join(webRoot, 'scripts', 'headless-export.mjs')));
});

test('export timeout covers headless-export internal waits (90s page load + 180s export)', () => {
  assert.ok(EXPORT_TIMEOUT_MS >= 270_000);
  assert.ok(RENDER_TIMEOUT_MS > 0);
});
