import test from 'node:test';
import assert from 'node:assert/strict';
import {
  CDP_METHODS,
  DEFAULT_CDP,
  TIP_CDP,
  discoverBoardPages,
  listBoardsFromBrowser,
  readPageState,
  runCdpMethod,
  toCdpBoard,
  withCdpBoard,
} from '../src/editorBoard.js';

// ---------------------------------------------------------------------------
// Fakes: a fake page runs the evaluate callback against a mock window so the
// real window.__GLINT_COPILOT__ contract code is exercised.
// ---------------------------------------------------------------------------

function makePage(bridge, { failEvaluate = false } = {}) {
  const page = {
    evaluateCalls: 0,
    async evaluate(fn, arg) {
      page.evaluateCalls += 1;
      if (failEvaluate) throw new Error('Target page closed');
      const hadWindow = Object.prototype.hasOwnProperty.call(globalThis, 'window');
      const previous = globalThis.window;
      globalThis.window = { __GLINT_COPILOT__: typeof bridge === 'function' ? bridge() : bridge };
      try {
        return await fn(arg);
      } finally {
        if (hadWindow) globalThis.window = previous;
        else delete globalThis.window;
      }
    },
  };
  return page;
}

function makeCdpState(overrides = {}) {
  return {
    ok: true,
    tabId: 'tab-1a2b3c4d',
    enabled: true,
    paused: false,
    focused: true,
    visible: true,
    lastActiveAt: 5000,
    lastEditedAt: 4000,
    href: 'http://localhost:4173/',
    title: 'Glint Studio',
    templateId: 'blink-play',
    templateName: 'Blink Play',
    frameCount: 3,
    generation: 7,
    link: 'https://example.test/session',
    ops: ['selectFrame'],
    ...overrides,
  };
}

function makeBridge(stateOverrides = {}, methods = {}) {
  const state = makeCdpState(stateOverrides);
  return {
    getState: () => state,
    getEditorState:
      methods.getEditorState ??
      (async () => ({
        ok: true,
        state: { frames: [{ index: 0 }], activeFrame: 0 },
        generation: state.generation,
        enabled: state.enabled,
        paused: state.paused,
        tabId: state.tabId,
      })),
    dispatch:
      methods.dispatch ??
      (async () => ({ ok: true, generation: state.generation + 1, applied: true })),
    boardPass:
      methods.boardPass ??
      (async () => ({ ok: true, generation: state.generation + 1, frames: state.frameCount })),
  };
}

function makeBrowser(pages) {
  const state = { pages, closeCalls: 0 };
  return {
    browser: {
      contexts: () => [{ pages: () => state.pages }],
      close: async () => {
        state.closeCalls += 1;
      },
    },
    state,
  };
}

// ---------------------------------------------------------------------------
// Constants, row mapping and discovery
// ---------------------------------------------------------------------------

test('editorBoard constants and bridge methods are intact', () => {
  assert.match(DEFAULT_CDP, /^https?:\/\//);
  assert.ok(TIP_CDP.includes('remote-debugging-port'));
  assert.ok(TIP_CDP.includes('cdpUrl'));
  assert.deepEqual(CDP_METHODS, ['getState', 'getEditorState', 'dispatch', 'boardPass']);
});

test('toCdpBoard maps getState() to a CDP row and rejects disabled/unusable states', () => {
  const row = toCdpBoard(makeCdpState());
  assert.deepEqual(row, {
    tabId: 'tab-1a2b3c4d',
    title: 'Glint Studio',
    href: 'http://localhost:4173/',
    enabled: true,
    paused: false,
    focused: true,
    visible: true,
    lastActiveAt: 5000,
    lastEditedAt: 4000,
    templateId: 'blink-play',
    templateName: 'Blink Play',
    frameCount: 3,
    generation: 7,
    transport: 'cdp',
  });

  assert.equal(toCdpBoard(makeCdpState({ enabled: false })), null);
  assert.equal(toCdpBoard(makeCdpState({ ok: false })), null);
  assert.equal(toCdpBoard(makeCdpState({ tabId: '   ' })), null);
  assert.equal(toCdpBoard(null), null);
  assert.equal(toCdpBoard(undefined), null);

  const sparse = toCdpBoard({
    ok: true,
    tabId: ' tab-x ',
    lastActiveAt: '12',
    lastEditedAt: -4,
    generation: 'nope',
    templateId: 42,
  });
  assert.equal(sparse.tabId, 'tab-x');
  assert.equal(sparse.title, '');
  assert.equal(sparse.href, '');
  assert.equal(sparse.enabled, true);
  assert.equal(sparse.paused, false);
  assert.equal(sparse.focused, false);
  assert.equal(sparse.visible, false);
  assert.equal(sparse.templateId, null);
  assert.equal(sparse.templateName, null);
  assert.equal(sparse.lastActiveAt, 12);
  assert.equal(sparse.lastEditedAt, 0);
  assert.equal(sparse.generation, 0);
  assert.equal(sparse.frameCount, 0);
  assert.equal(sparse.transport, 'cdp');
});

test('readPageState reads window.__GLINT_COPILOT__.getState() and tolerates broken pages', async () => {
  const page = makePage({ getState: () => makeCdpState() });
  const state = await readPageState(page);
  assert.equal(state.tabId, 'tab-1a2b3c4d');

  assert.equal(await readPageState(makePage(null)), null);
  assert.equal(
    await readPageState(
      makePage({
        getState: () => {
          throw new Error('boom');
        },
      }),
    ),
    null,
  );
  assert.equal(await readPageState(makePage({ getState: () => ({ ok: false, error: 'no' }) })), null);
  assert.equal(await readPageState(makePage({ getState: () => ({ ok: true }) })), null);
  assert.equal(await readPageState(makePage(null, { failEvaluate: true })), null);
});

test('listBoardsFromBrowser discovers enabled tabs, dedupes by tabId and ranks them', async () => {
  const disabled = makePage(makeBridge({ tabId: 'tab-off', enabled: false }));
  const plain = makePage(null);
  const closed = makePage(null, { failEvaluate: true });
  const older = makePage(
    makeBridge({ tabId: 'tab-b', title: 'Older', focused: false, visible: true, lastActiveAt: 1000 }),
  );
  const focused = makePage(
    makeBridge({ tabId: 'tab-a', title: 'Focused', focused: true, visible: true, lastActiveAt: 500 }),
  );
  const duplicate = makePage(makeBridge({ tabId: 'tab-a', title: 'Duplicate' }));
  const { browser } = makeBrowser([disabled, plain, closed, older, focused, duplicate]);

  const entries = await discoverBoardPages(browser);
  assert.deepEqual(entries.map((entry) => entry.board.tabId), ['tab-b', 'tab-a']);
  assert.equal(entries[0].board.title, 'Older');
  assert.equal(entries[1].page, focused);

  const boards = await listBoardsFromBrowser(browser);
  assert.deepEqual(boards.map((row) => row.tabId), ['tab-a', 'tab-b']);
  assert.equal(boards[0].title, 'Focused');
  assert.equal(boards[0].transport, 'cdp');
  assert.equal(boards[0].enabled, true);
  assert.equal(boards[1].focused, false);
  assert.equal(boards[1].visible, true);

  assert.deepEqual(await listBoardsFromBrowser(makeBrowser([]).browser), []);
});

// ---------------------------------------------------------------------------
// runCdpMethod
// ---------------------------------------------------------------------------

test('runCdpMethod calls the page bridge contract for each method', async () => {
  const dispatchCalls = [];
  const boardPassCalls = [];
  const bridge = makeBridge(
    { tabId: 'tab-x', generation: 3 },
    {
      dispatch: async (op, args, opts) => {
        dispatchCalls.push({ op, args, opts });
        return { ok: true, generation: 4, applied: op };
      },
      boardPass: async (opts) => {
        boardPassCalls.push(opts);
        return { ok: true, generation: 5, frames: 3 };
      },
    },
  );
  const page = makePage(bridge);

  assert.deepEqual(await runCdpMethod(page, 'getState'), makeCdpState({ tabId: 'tab-x', generation: 3 }));
  assert.deepEqual(await runCdpMethod(page, 'getEditorState'), {
    ok: true,
    state: { frames: [{ index: 0 }], activeFrame: 0 },
    generation: 3,
    enabled: true,
    paused: false,
    tabId: 'tab-x',
  });

  const dispatchRes = await runCdpMethod(page, 'dispatch', {
    op: 'selectFrame',
    args: { frameIndex: 1 },
    present: true,
    paceMs: 25,
  });
  assert.deepEqual(dispatchRes, { ok: true, generation: 4, applied: 'selectFrame' });
  assert.deepEqual(dispatchCalls[0], {
    op: 'selectFrame',
    args: { frameIndex: 1 },
    opts: { present: true, paceMs: 25 },
  });

  await runCdpMethod(page, 'dispatch', { op: 'setText', args: { text: 'Hi' } });
  assert.equal(dispatchCalls[1].op, 'setText');
  assert.deepEqual(dispatchCalls[1].args, { text: 'Hi' });
  assert.equal(dispatchCalls[1].opts.present, true);
  assert.equal(dispatchCalls[1].opts.paceMs, undefined);

  const passRes = await runCdpMethod(page, 'boardPass', { sourceIndex: 1, paceMs: 40 });
  assert.deepEqual(passRes, { ok: true, generation: 5, frames: 3 });
  assert.deepEqual(boardPassCalls[0], { sourceIndex: 1, paceMs: 40 });

  await runCdpMethod(page, 'boardPass', {});
  assert.equal(boardPassCalls[1].sourceIndex, undefined);
  assert.equal(boardPassCalls[1].paceMs, undefined);
});

test('runCdpMethod reports missing bridges, bad responses, bad methods and evaluate errors', async () => {
  assert.deepEqual(await runCdpMethod(makePage({}), 'dispatch', { op: 'setText' }), {
    ok: false,
    error: 'bridge_missing',
  });
  assert.deepEqual(await runCdpMethod(makePage({}), 'getEditorState'), {
    ok: false,
    error: 'bridge_missing',
  });
  assert.deepEqual(await runCdpMethod(makePage({}), 'boardPass', {}), {
    ok: false,
    error: 'bridge_missing',
  });

  assert.deepEqual(
    await runCdpMethod(makePage({ getEditorState: async () => null }), 'getEditorState'),
    { ok: false, error: 'bad_response', method: 'getEditorState' },
  );
  assert.deepEqual(
    await runCdpMethod(makePage({ getState: () => 'nope' }), 'getState'),
    { ok: false, error: 'bad_response', method: 'getState' },
  );

  assert.deepEqual(await runCdpMethod(makePage({}), 'bogus', {}), {
    ok: false,
    error: 'bad_method',
    method: 'bogus',
  });
  assert.deepEqual(await runCdpMethod(null, 'getState'), {
    ok: false,
    error: 'page_unavailable',
  });
  assert.deepEqual(await runCdpMethod(makePage(null, { failEvaluate: true }), 'getEditorState'), {
    ok: false,
    error: 'page_error',
    detail: 'Target page closed',
    method: 'getEditorState',
  });
});

// ---------------------------------------------------------------------------
// withCdpBoard: target resolution + lifecycle
// ---------------------------------------------------------------------------

test('withCdpBoard auto-targets the only tab, runs the method and always closes the browser', async () => {
  const dispatchCalls = [];
  const bridge = makeBridge(
    { tabId: 'tab-a', focused: true, visible: true, generation: 8 },
    {
      dispatch: async (op, args, opts) => {
        dispatchCalls.push({ op, args, opts });
        return { ok: true, generation: 9, frameIndex: 1 };
      },
    },
  );
  const page = makePage(bridge);
  const { browser, state } = makeBrowser([page]);
  let seenUrl;

  const res = await withCdpBoard(
    {
      cdpUrl: 'http://127.0.0.1:9333',
      connect: async (url) => {
        seenUrl = url;
        return browser;
      },
    },
    async (targetPage, board, ctx) => {
      const pageResult = await runCdpMethod(targetPage, 'dispatch', {
        op: 'selectFrame',
        args: { frameIndex: 1 },
        present: true,
        paceMs: 20,
      });
      return { board, reason: ctx.resolution.reason, boards: ctx.boards.length, pageResult };
    },
  );

  assert.equal(seenUrl, 'http://127.0.0.1:9333');
  assert.equal(res.board.tabId, 'tab-a');
  assert.equal(res.reason, 'only_board');
  assert.equal(res.boards, 1);
  assert.deepEqual(res.pageResult, { ok: true, generation: 9, frameIndex: 1 });
  assert.deepEqual(dispatchCalls, [
    { op: 'selectFrame', args: { frameIndex: 1 }, opts: { present: true, paceMs: 20 } },
  ]);
  assert.equal(state.closeCalls, 1);
});

test('withCdpBoard honors an explicit tabId (case-insensitive trim) over the focused tab', async () => {
  const focusedPage = makePage(makeBridge({ tabId: 'tab-focus', title: 'Focus', focused: true, visible: true }));
  const otherPage = makePage(makeBridge({ tabId: 'tab-other', title: 'Other', focused: false, visible: true }));
  const { browser, state } = makeBrowser([focusedPage, otherPage]);

  let seenTabId = null;
  const res = await withCdpBoard(
    { tabId: ' TAB-OTHER ', connect: async () => browser },
    async (page, board, ctx) => {
      seenTabId = board.tabId;
      assert.equal(page, otherPage);
      return { ok: true, reason: ctx.resolution.reason, title: board.title };
    },
  );
  assert.deepEqual(res, { ok: true, reason: 'explicit', title: 'Other' });
  assert.equal(seenTabId, 'tab-other');
  assert.equal(state.closeCalls, 1);
});

test('withCdpBoard reports ambiguous_board instead of guessing between equally active tabs', async () => {
  const a = makePage(makeBridge({ tabId: 'tab-a', focused: true, visible: true, lastActiveAt: 10_000 }));
  const b = makePage(makeBridge({ tabId: 'tab-b', focused: true, visible: true, lastActiveAt: 9500 }));
  const { browser, state } = makeBrowser([a, b]);
  let called = 0;

  const res = await withCdpBoard({ connect: async () => browser }, async () => {
    called += 1;
    return { ok: true };
  });

  assert.equal(called, 0);
  assert.equal(state.closeCalls, 1);
  assert.equal(res.ok, false);
  assert.equal(res.error, 'ambiguous_board');
  assert.equal(res.transport, 'cdp');
  assert.deepEqual(res.candidates.map((c) => c.tabId), ['tab-a', 'tab-b']);
  assert.deepEqual(res.boards.map((c) => c.tabId), ['tab-a', 'tab-b']);
  assert.match(res.tip, /Ask the user/);
});

test('withCdpBoard reports board_not_found with the discovered boards and closes the browser', async () => {
  const page = makePage(makeBridge({ tabId: 'tab-a', title: 'A' }));
  const { browser, state } = makeBrowser([page]);
  let called = 0;

  const res = await withCdpBoard({ tabId: 'tab-zzz', connect: async () => browser }, async () => {
    called += 1;
    return { ok: true };
  });

  assert.equal(called, 0);
  assert.equal(state.closeCalls, 1);
  assert.equal(res.ok, false);
  assert.equal(res.error, 'board_not_found');
  assert.equal(res.tabId, 'tab-zzz');
  assert.equal(res.transport, 'cdp');
  assert.deepEqual(res.boards.map((row) => row.tabId), ['tab-a']);
  assert.ok(res.tip.includes('omit tabId'));
});

test('withCdpBoard reports no_board when no enabled Studio tab is open', async () => {
  const disabled = makePage(makeBridge({ tabId: 'tab-off', enabled: false }));
  const plain = makePage(null);
  const { browser, state } = makeBrowser([disabled, plain]);
  let called = 0;

  const res = await withCdpBoard({ connect: async () => browser }, async () => {
    called += 1;
    return { ok: true };
  });

  assert.equal(called, 0);
  assert.equal(state.closeCalls, 1);
  assert.deepEqual(res, {
    ok: false,
    error: 'no_board',
    boards: [],
    tip: res.tip,
    transport: 'cdp',
  });
  assert.ok(res.tip.includes('Allow agent'));
});

test('withCdpBoard surfaces CDP connection failures without calling the callback', async () => {
  let called = 0;
  const res = await withCdpBoard(
    {
      cdpUrl: 'http://127.0.0.1:9333',
      connect: async () => {
        throw Object.assign(new Error('cdp_unavailable: ECONNREFUSED'), {
          code: 'cdp_unavailable',
          tip: TIP_CDP,
        });
      },
    },
    async () => {
      called += 1;
      return { ok: true };
    },
  );

  assert.equal(called, 0);
  assert.deepEqual(res, {
    ok: false,
    error: 'cdp_unavailable',
    detail: 'cdp_unavailable: ECONNREFUSED',
    tip: TIP_CDP,
    transport: 'none',
  });

  const plain = await withCdpBoard(
    { connect: async () => { throw new Error('boom'); } },
    async () => ({ ok: true }),
  );
  assert.equal(plain.error, 'cdp_unavailable');
  assert.equal(plain.detail, 'boom');
  assert.equal(plain.tip, TIP_CDP);
});

test('withCdpBoard uses DEFAULT_CDP when no cdpUrl is given and closes the browser on callback errors', async () => {
  const page = makePage(makeBridge({ tabId: 'tab-a' }));
  const { browser, state } = makeBrowser([page]);
  let seenUrl;

  await assert.rejects(
    withCdpBoard(
      {
        connect: async (url) => {
          seenUrl = url;
          return browser;
        },
      },
      async () => {
        throw new Error('op failed');
      },
    ),
    /op failed/,
  );
  assert.equal(seenUrl, DEFAULT_CDP);
  assert.equal(state.closeCalls, 1);
});

test('withCdpBoard resolves the page for a duplicate tabId to the first discovered page', async () => {
  const first = makePage(makeBridge({ tabId: 'tab-dup', title: 'First' }));
  const second = makePage(makeBridge({ tabId: 'tab-dup', title: 'Second' }));
  const { browser } = makeBrowser([first, second]);

  const res = await withCdpBoard({ tabId: 'tab-dup', connect: async () => browser }, async (page, board) => ({
    ok: true,
    samePage: page === first,
    title: board.title,
  }));
  assert.deepEqual(res, { ok: true, samePage: true, title: 'First' });
});
