import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
  screenCandidates,
  screenRef,
  sessionScreens,
  validateSessionDir,
} from '../src/session.js';

async function makeSessionDir(t, { files = {}, session } = {}) {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'glint-session-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  for (const [name, data] of Object.entries(files)) {
    const target = path.join(dir, name);
    await mkdir(path.dirname(target), { recursive: true });
    await writeFile(target, data);
  }
  if (session !== undefined) {
    await writeFile(
      path.join(dir, 'session.json'),
      typeof session === 'string' ? session : JSON.stringify(session),
    );
  }
  return dir;
}

test('sessionScreens prefers screens, falls back to legacy screenshots, normalizes scalars', () => {
  assert.deepEqual(sessionScreens({ screens: ['a.png'], screenshots: ['b.png'] }), ['a.png']);
  // Same semantics as the original `session.screens || session.screenshots`: an
  // empty screens array is truthy, so it does not fall through to screenshots.
  assert.deepEqual(sessionScreens({ screens: [], screenshots: ['b.png'] }), []);
  assert.deepEqual(sessionScreens({ screens: null, screenshots: ['b.png'] }), ['b.png']);
  assert.deepEqual(sessionScreens({ screenshots: ['b.png'] }), ['b.png']);
  assert.deepEqual(sessionScreens({ screens: 'a.png' }), ['a.png']);
  assert.deepEqual(sessionScreens({ screens: { path: 'a.png' } }), [{ path: 'a.png' }]);
  assert.deepEqual(sessionScreens({}), []);
  assert.deepEqual(sessionScreens(null), []);
});

test('screenRef reads string entries and path/file/filename objects', () => {
  assert.equal(screenRef('a.png'), 'a.png');
  assert.equal(screenRef({ path: 'p.png', file: 'f.png' }), 'p.png');
  assert.equal(screenRef({ file: 'f.png', filename: 'n.png' }), 'f.png');
  assert.equal(screenRef({ filename: 'n.png' }), 'n.png');
  assert.equal(screenRef({}), null);
  assert.equal(screenRef(42), null);
});

test('screenCandidates resolves relative, nested, absolute and basename fallbacks', () => {
  const dir = path.resolve('/tmp/session');
  assert.deepEqual(screenCandidates(dir, 'a.png'), [path.join(dir, 'a.png')]);
  assert.deepEqual(screenCandidates(dir, 'sub/a.png'), [
    path.join(dir, 'sub/a.png'),
    path.join(dir, 'a.png'),
  ]);
  const abs = path.resolve('/tmp/elsewhere/a.png');
  assert.deepEqual(screenCandidates(dir, abs), [abs, path.join(dir, 'a.png')]);
  const inside = path.join(dir, 'a.png');
  assert.deepEqual(screenCandidates(dir, inside), [inside]);
  assert.deepEqual(screenCandidates(dir, ''), []);
  assert.deepEqual(screenCandidates(dir, null), []);
});

test('validateSessionDir accepts a Bridge-style session (basenames + version)', async (t) => {
  const dir = await makeSessionDir(t, {
    files: { 'shot1.png': 'png', 'shot2.png': 'png' },
    session: {
      screens: ['shot1.png', 'shot2.png'],
      store: 'play/phone',
      version: '1.0',
      app: 'MyApp',
    },
  });
  const result = await validateSessionDir(dir);
  assert.equal(result.ok, true);
  assert.equal(result.dir, path.resolve(dir));
  assert.equal(result.screenCount, 2);
  assert.equal(result.resolved, 2);
  assert.deepEqual(result.errors, []);
  assert.equal(result.app, 'MyApp');
  assert.equal(result.store, 'play/phone');
  assert.deepEqual(result.sessionKeys, ['screens', 'store', 'version', 'app']);
});

test('validateSessionDir accepts legacy screenshots, object entries, nested and absolute paths', async (t) => {
  const outside = await mkdtemp(path.join(os.tmpdir(), 'glint-outside-'));
  t.after(() => rm(outside, { recursive: true, force: true }));
  const absShot = path.join(outside, 'abs.png');
  await writeFile(absShot, 'png');

  const dir = await makeSessionDir(t, {
    files: { 'nested/deep.png': 'png' },
    session: {
      version: '1.0',
      screenshots: [{ path: 'nested/deep.png' }, { file: absShot }],
    },
  });
  const result = await validateSessionDir(dir);
  assert.equal(result.ok, true, JSON.stringify(result.errors));
  assert.equal(result.screenCount, 2);
  assert.equal(result.resolved, 2);
});

test('validateSessionDir reports missing files but still counts resolved ones', async (t) => {
  const dir = await makeSessionDir(t, {
    files: { 'present.png': 'png' },
    session: { version: '1.0', screens: ['present.png', 'missing.png'] },
  });
  const result = await validateSessionDir(dir);
  assert.equal(result.ok, false);
  assert.equal(result.screenCount, 2);
  assert.equal(result.resolved, 1);
  assert.deepEqual(result.errors, ['missing file: missing.png']);
});

test('validateSessionDir counts inline data: screens as resolved', async (t) => {
  const dir = await makeSessionDir(t, {
    session: { version: '1.0', screens: ['data:image/png;base64,AAAA'] },
  });
  const result = await validateSessionDir(dir);
  assert.equal(result.ok, true);
  assert.equal(result.resolved, 1);
});

test('validateSessionDir falls back to PNGs when the screen list is empty', async (t) => {
  const dir = await makeSessionDir(t, {
    files: { 'a.png': 'png', 'b.png': 'png', 'notes.txt': 'x' },
    session: { version: '1.0' },
  });
  const result = await validateSessionDir(dir);
  assert.equal(result.ok, true);
  assert.equal(result.resolved, 2);
  assert.equal(result.screenCount, 2);
});

test('validateSessionDir flags sessions with no version/screens and no PNGs', async (t) => {
  const dir = await makeSessionDir(t, { session: {} });
  const result = await validateSessionDir(dir);
  assert.equal(result.ok, false);
  assert.deepEqual(result.errors, ['missing version/screens', 'no screens and no PNGs in folder']);
  assert.equal(result.resolved, 0);
  assert.equal(result.screenCount, 0);
});

test('validateSessionDir keeps "missing version/screens" when only bare PNGs exist', async (t) => {
  const dir = await makeSessionDir(t, {
    files: { 'a.png': 'png' },
    session: {},
  });
  const result = await validateSessionDir(dir);
  assert.equal(result.ok, false);
  assert.deepEqual(result.errors, ['missing version/screens']);
  assert.equal(result.resolved, 1);
});

test('validateSessionDir returns structured errors for missing, invalid and non-object session.json', async (t) => {
  const noFile = await makeSessionDir(t);
  const missing = await validateSessionDir(noFile);
  assert.equal(missing.ok, false);
  assert.match(missing.errors[0], /cannot read session\.json: ENOENT/);
  assert.equal(missing.screenCount, 0);

  const badJson = await makeSessionDir(t, { session: '{ not json' });
  const invalid = await validateSessionDir(badJson);
  assert.equal(invalid.ok, false);
  assert.match(invalid.errors[0], /invalid session\.json/);

  const arrayJson = await makeSessionDir(t, { session: '[]' });
  const notObject = await validateSessionDir(arrayJson);
  assert.equal(notObject.ok, false);
  assert.deepEqual(notObject.errors, ['session.json must contain a JSON object']);
});
