import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import {
  PYTHON_ENV_VAR,
  PYTHON_PROBE_CODE,
  clearPythonCache,
  probePython,
  pythonCandidates,
  resolvePython,
} from '../src/python.js';

function fakeChild() {
  const child = new EventEmitter();
  child.stdout = new EventEmitter();
  child.stderr = new EventEmitter();
  child.killed = false;
  child.kill = () => { child.killed = true; };
  return child;
}

test('pythonCandidates uses GLINT_PYTHON as the only candidate', () => {
  assert.deepEqual(
    pythonCandidates({ env: { [PYTHON_ENV_VAR]: '  /opt/py/bin/python3  ' }, platform: 'linux' }),
    [{ command: '/opt/py/bin/python3', source: 'env' }],
  );
  assert.deepEqual(
    pythonCandidates({ env: { [PYTHON_ENV_VAR]: 'C:\\Python314\\python.exe' }, platform: 'win32' }),
    [{ command: 'C:\\Python314\\python.exe', source: 'env' }],
  );
});

test('pythonCandidates is platform-aware; posix order is unchanged', () => {
  assert.deepEqual(
    pythonCandidates({ env: {}, platform: 'win32' }).map((c) => c.command),
    ['python', 'python3', 'py'],
  );
  assert.deepEqual(
    pythonCandidates({ env: {}, platform: 'linux' }).map((c) => c.command),
    ['python3', 'python'],
  );
  assert.deepEqual(
    pythonCandidates({ env: {}, platform: 'darwin' }).map((c) => c.command),
    ['python3', 'python'],
  );
});

test('blank GLINT_PYTHON is ignored', () => {
  assert.deepEqual(
    pythonCandidates({ env: { [PYTHON_ENV_VAR]: '   ' }, platform: 'linux' }).map((c) => c.command),
    ['python3', 'python'],
  );
});

test('probePython accepts Python 3 and reports its version', async () => {
  const calls = [];
  const spawnImpl = (command, args, opts) => {
    calls.push({ command, args, opts });
    const child = fakeChild();
    setImmediate(() => {
      child.stdout.emit('data', Buffer.from('3.14.5\r\n'));
      child.emit('close', 0, null);
    });
    return child;
  };
  const res = await probePython('python', { spawnImpl });
  assert.deepEqual(res, { ok: true, command: 'python', version: '3.14.5' });
  assert.equal(calls[0].command, 'python');
  assert.deepEqual(calls[0].args, ['-c', PYTHON_PROBE_CODE]);
  assert.equal(calls[0].opts.shell, false);
});

test('probePython reports a missing command as not_found', async () => {
  const spawnImpl = () => {
    const child = fakeChild();
    setImmediate(() => {
      child.emit('error', Object.assign(new Error('spawn missing ENOENT'), { code: 'ENOENT' }));
    });
    return child;
  };
  const res = await probePython('missing', { spawnImpl });
  assert.equal(res.ok, false);
  assert.equal(res.reason, 'not_found');
  assert.match(res.detail, /ENOENT/);
});

test('probePython rejects the Windows Store python3 stub (exit 9009) with its message', async () => {
  const spawnImpl = () => {
    const child = fakeChild();
    setImmediate(() => {
      child.stderr.emit(
        'data',
        Buffer.from('Python was not found; run without arguments to install from the Microsoft Store.\r\n'),
      );
      child.emit('close', 9009, null);
    });
    return child;
  };
  const res = await probePython('python3', { spawnImpl });
  assert.equal(res.ok, false);
  assert.equal(res.reason, 'failed');
  assert.equal(res.exitCode, 9009);
  assert.match(res.detail, /Python was not found/);
});

test('probePython distinguishes Python 2 (exit 1) from a crash', async () => {
  const spawnImpl = () => {
    const child = fakeChild();
    setImmediate(() => {
      child.stdout.emit('data', Buffer.from('2.7.18\n'));
      child.emit('close', 1, null);
    });
    return child;
  };
  const res = await probePython('python2', { spawnImpl });
  assert.equal(res.ok, false);
  assert.equal(res.reason, 'not_python3');
});

test('probePython times out and kills a hanging interpreter', async () => {
  const child = fakeChild();
  const res = await probePython('slow', { spawnImpl: () => child, timeoutMs: 25 });
  assert.equal(res.ok, false);
  assert.equal(res.reason, 'timeout');
  assert.equal(child.killed, true);
});

test('probePython turns a synchronous spawn throw into spawn_error', async () => {
  const res = await probePython('boom', {
    spawnImpl: () => { throw Object.assign(new Error('invalid option'), { code: 'EINVAL' }); },
  });
  assert.equal(res.ok, false);
  assert.equal(res.reason, 'spawn_error');
  assert.match(res.detail, /invalid option/);
});

test('resolvePython skips failing candidates and picks the first working one', async () => {
  const probed = [];
  const res = await resolvePython({
    env: {},
    platform: 'win32',
    cache: false,
    probe: async (cmd) => {
      probed.push(cmd);
      if (cmd === 'python') return { ok: false, reason: 'failed', detail: 'stub' };
      return { ok: true, version: '3.12.1' };
    },
  });
  assert.deepEqual(res, { command: 'python3', source: 'default', version: '3.12.1' });
  assert.deepEqual(probed, ['python', 'python3']);
});

test('resolvePython honors GLINT_PYTHON without falling back', async () => {
  const probed = [];
  await assert.rejects(
    resolvePython({
      env: { [PYTHON_ENV_VAR]: '/bad/python' },
      platform: 'linux',
      cache: false,
      probe: async (cmd) => {
        probed.push(cmd);
        return { ok: false, reason: 'not_found', detail: 'spawn /bad/python ENOENT' };
      },
    }),
    (err) => {
      assert.equal(err.code, 'python_not_found');
      assert.match(err.message, /GLINT_PYTHON is set to "\/bad\/python"/);
      assert.match(err.message, /not a working Python 3 interpreter/);
      assert.match(err.message, /not_found/);
      assert.match(err.message, /spawn \/bad\/python ENOENT/);
      return true;
    },
  );
  assert.deepEqual(probed, ['/bad/python']);
});

test('resolvePython failure lists every candidate and gives an actionable hint', async () => {
  await assert.rejects(
    resolvePython({
      env: {},
      platform: 'win32',
      cache: false,
      probe: async (cmd) => ({
        ok: false,
        reason: cmd === 'python3' ? 'failed' : 'not_found',
        detail: cmd === 'python3' ? 'Python was not found' : null,
      }),
    }),
    (err) => {
      assert.equal(err.code, 'python_not_found');
      assert.match(err.message, /No working Python 3 interpreter found/);
      for (const name of ['python', 'python3', 'py']) {
        assert.match(err.message, new RegExp(`- ${name}:`));
      }
      assert.match(err.message, /Python was not found/);
      assert.match(err.message, /GLINT_PYTHON/);
      assert.match(err.message, /C:\\Python314\\python\.exe/);
      assert.equal(err.candidates.length, 3);
      return true;
    },
  );
});

test('resolvePython caches successes but retries failures', async () => {
  clearPythonCache();
  try {
    let calls = 0;
    const env = { [PYTHON_ENV_VAR]: '/fake/cached-python' };
    const first = await resolvePython({
      env,
      platform: 'linux',
      probe: async () => { calls += 1; return { ok: true, version: '3.11.0' }; },
    });
    const second = await resolvePython({
      env,
      platform: 'linux',
      probe: async () => { calls += 1; return { ok: false, reason: 'not_found' }; },
    });
    assert.deepEqual(first, second);
    assert.equal(calls, 1);

    let attempts = 0;
    const flakyEnv = { [PYTHON_ENV_VAR]: '/fake/flaky-python' };
    await assert.rejects(resolvePython({
      env: flakyEnv,
      platform: 'linux',
      probe: async () => { attempts += 1; return { ok: false, reason: 'not_found' }; },
    }));
    const recovered = await resolvePython({
      env: flakyEnv,
      platform: 'linux',
      probe: async () => { attempts += 1; return { ok: true, version: '3.11.0' }; },
    });
    assert.equal(recovered.command, '/fake/flaky-python');
    assert.equal(attempts, 2);
  } finally {
    clearPythonCache();
  }
});

test('real probe finds a working Python 3 on this machine (skipped when absent)', async (t) => {
  let resolved;
  try {
    resolved = await resolvePython({ cache: false });
  } catch (err) {
    if (err.code === 'python_not_found') {
      t.skip('No working Python 3 interpreter installed');
      return;
    }
    throw err;
  }
  assert.equal(typeof resolved.command, 'string');
  assert.ok(resolved.command.length > 0);
  assert.match(resolved.version || '', /^3\./);
});
