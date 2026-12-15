import test from 'node:test';
import assert from 'node:assert/strict';
import {
  DEFAULT_CDP,
  TIP_CDP,
  TIP_PAIR,
  findBoardPage,
  listBoardsFromBrowser,
  mergeBoards,
  normalizePairCode,
  shouldReplaceBoard,
  sortBoards,
  titleHasBoardCode,
  withBoard,
} from '../src/editorBoard.js';

function makePage({
  title = '',
  code = null,
  rows = [],
  live = null,
  failTitle = false,
  failEvaluate = false,
} = {}) {
  const page = {
    titleCalls: 0,
    evaluateCalls: [],
    frontCalls: 0,
    async title() {
      page.titleCalls += 1;
      if (failTitle) throw new Error('page closed');
      return title;
    },
    async evaluate(fn, arg) {
      page.evaluateCalls.push({ src: String(fn), arg });
      if (failEvaluate) throw new Error('evaluate failed');
      const src = String(fn);
      if (src.includes('listBoards')) return rows;
      if (src.includes('hasFocus')) return live;
      if (src.includes('isThisBoard')) return Boolean(code) && arg === code;
      return undefined;
    },
    async bringToFront() {
      page.frontCalls += 1;
    },
  };
  return page;
}

function makeBrowser(pages) {
  const state = { pages, closeCalls: 0 };
  const browser = {
    contexts: () => [{ pages: () => state.pages }],
    close: async () => { state.closeCalls += 1; },
  };
  return { browser, state };
}

test('editorBoard constants and tips are intact', () => {
  assert.match(DEFAULT_CDP, /^https?:\/\//);
  assert.ok(TIP_CDP.includes('remote-debugging-port'));
  assert.ok(TIP_PAIR.includes('Allow agent'));
});

test('normalizePairCode trims and uppercases', () => {
  assert.equal(normalizePairCode(' k7mp '), 'K7MP');
  assert.equal(normalizePairCode('ab12'), 'AB12');
  assert.equal(normalizePairCode(''), '');
  assert.equal(normalizePairCode(null), '');
  assert.equal(normalizePairCode(undefined), '');
});

test('titleHasBoardCode matches the Glint Web title prefix', () => {
  assert.equal(titleHasBoardCode('[Glint K7MP] Glint Studio', 'k7mp'), true);
  assert.equal(titleHasBoardCode('[Glint K7MP] Glint Studio', ' K7MP '), true);
  assert.equal(titleHasBoardCode('Glint Studio', 'K7MP'), false);
  assert.equal(titleHasBoardCode('[Glint ABCD] Glint Studio', 'K7MP'), false);
  assert.equal(titleHasBoardCode(null, 'K7MP'), false);
  assert.equal(titleHasBoardCode('[Glint K7MP] Glint Studio', ''), false);
});

test('shouldReplaceBoard and sortBoards follow focused/newest rules without mutating input', () => {
  assert.equal(shouldReplaceBoard(undefined, { updatedAt: 1 }), true);
  assert.equal(shouldReplaceBoard({ focused: false, updatedAt: 10 }, { focused: false, updatedAt: 10 }), false);
  assert.equal(shouldReplaceBoard({ focused: false, updatedAt: 10 }, { focused: false, updatedAt: 11 }), true);
  assert.equal(shouldReplaceBoard({ focused: false, updatedAt: 10 }, { focused: true, updatedAt: 5 }), true);
  assert.equal(shouldReplaceBoard({ focused: true, updatedAt: 10 }, { focused: false, updatedAt: 20 }), true);
  assert.equal(shouldReplaceBoard({ focused: true, updatedAt: 10 }, { focused: false, updatedAt: 5 }), false);

  const input = [
    { pairCode: 'B', focused: false, updatedAt: 30 },
    { pairCode: 'A', focused: true, updatedAt: 10 },
    { pairCode: 'C', focused: false, updatedAt: 50 },
  ];
  const sorted = sortBoards(input);
  assert.deepEqual(sorted.map((b) => b.pairCode), ['A', 'C', 'B']);
  assert.deepEqual(input.map((b) => b.pairCode), ['B', 'A', 'C']);
});

test('mergeBoards dedupes registry rows, overlays live bridges and sorts', () => {
  const rows = [
    { pairCode: 'k7mp', focused: false, updatedAt: 10, title: 'old' },
    { pairCode: 'K7MP', focused: true, updatedAt: 5, title: 'newer but focused' },
    { pairCode: 'abcd', focused: false, updatedAt: 20, enabled: true },
    { focused: true },
    null,
  ];
  const liveRows = [
    {
      pairCode: 'k7mp',
      generation: 2,
      focused: true,
      href: 'http://127.0.0.1:4173/editor',
      title: '[Glint K7MP] Glint Studio',
      live: true,
    },
    { pairCode: 'wxyz', focused: false, updatedAt: 1 },
    { pairCode: '' },
  ];
  const merged = mergeBoards(rows, liveRows);
  assert.deepEqual(merged.map((b) => b.pairCode), ['K7MP', 'ABCD', 'WXYZ']);
  assert.deepEqual(merged[0], {
    pairCode: 'K7MP',
    focused: true,
    updatedAt: 5,
    title: '[Glint K7MP] Glint Studio',
    generation: 2,
    href: 'http://127.0.0.1:4173/editor',
    live: true,
  });
  assert.equal(merged[1].enabled, true);
  assert.equal(merged[1].focused, false);
});

test('mergeBoards handles empty input', () => {
  assert.deepEqual(mergeBoards(), []);
  assert.deepEqual(mergeBoards([], []), []);
  assert.deepEqual(mergeBoards(null, null), []);
});

test('findBoardPage matches by title prefix first and normalizes the code', async () => {
  const wrong = makePage({ title: 'Glint Studio home', code: 'ABCD' });
  const right = makePage({ title: '[Glint K7MP] Glint Studio', code: 'K7MP' });
  const { browser } = makeBrowser([wrong, right]);

  const found = await findBoardPage(browser, ' k7mp ');
  assert.equal(found, right);
  assert.equal(right.evaluateCalls.length, 0);
});

test('findBoardPage falls back to window.__GLINT_COPILOT__.isThisBoard', async () => {
  const first = makePage({ title: 'Glint Studio', code: 'ABCD' });
  const second = makePage({ title: 'Glint Studio', code: 'K7MP' });
  const { browser } = makeBrowser([first, second]);

  const found = await findBoardPage(browser, 'k7mp');
  assert.equal(found, second);
  assert.equal(first.evaluateCalls.at(-1).arg, 'K7MP');
  assert.equal(second.evaluateCalls.at(-1).arg, 'K7MP');
});

test('findBoardPage skips closed pages and returns null when nothing matches', async () => {
  const closed = makePage({ title: 'x', failTitle: true, failEvaluate: true });
  const open = makePage({ title: 'Glint Studio', code: 'WXYZ' });
  const right = makePage({ title: '[Glint K7MP] Glint Studio', code: 'K7MP' });
  const { browser } = makeBrowser([closed, open, right]);
  assert.equal(await findBoardPage(browser, 'K7MP'), right);

  const { browser: none } = makeBrowser([open, closed]);
  assert.equal(await findBoardPage(none, 'K7MP'), null);
  assert.equal(await findBoardPage(none, ''), null);
});

test('listBoardsFromBrowser merges registry rows and live bridges across tabs', async () => {
  const page1 = makePage({
    title: '[Glint K7MP] Glint Studio',
    rows: [{ pairCode: 'k7mp', focused: false, updatedAt: 10, title: 'Row K7MP' }],
    live: {
      pairCode: 'K7MP',
      generation: 3,
      focused: true,
      href: 'http://127.0.0.1:4173/editor?board=K7MP',
      title: '[Glint K7MP] Glint Studio',
      live: true,
    },
  });
  const page2 = makePage({
    title: '[Glint ABCD] Glint Studio',
    rows: [],
    live: {
      pairCode: 'abcd',
      generation: 1,
      focused: false,
      href: 'http://127.0.0.1:4173/editor?board=ABCD',
      title: '[Glint ABCD] Glint Studio',
      live: true,
    },
  });
  const failing = makePage({ failEvaluate: true, failTitle: true });
  const { browser } = makeBrowser([page1, page2, failing]);

  const boards = await listBoardsFromBrowser(browser);
  assert.deepEqual(boards.map((b) => b.pairCode), ['K7MP', 'ABCD']);
  assert.equal(boards[0].live, true);
  assert.equal(boards[0].generation, 3);
  assert.equal(boards[0].title, '[Glint K7MP] Glint Studio');
  assert.equal(boards[0].updatedAt, 10);
  assert.equal(boards[1].focused, false);
  assert.equal(boards[1].live, true);
});

test('listBoardsFromBrowser supports registry-only boards and empty browsers', async () => {
  const page = makePage({
    title: 'Glint Studio',
    rows: [{ pairCode: 'zzzz', focused: true, updatedAt: 50, enabled: true }],
    live: null,
  });
  const { browser } = makeBrowser([page]);
  const boards = await listBoardsFromBrowser(browser);
  assert.deepEqual(boards, [{ pairCode: 'ZZZZ', focused: true, updatedAt: 50, enabled: true }]);

  const { browser: empty } = makeBrowser([]);
  assert.deepEqual(await listBoardsFromBrowser(empty), []);
});

test('withBoard rejects invalid pair codes without connecting', async () => {
  let connects = 0;
  let called = 0;
  const connect = async () => { connects += 1; return makeBrowser([]).browser; };
  for (const code of ['', '   ', 'abc', null]) {
    const res = await withBoard(code, async () => { called += 1; return { ok: true }; }, { connect });
    assert.deepEqual(res, { ok: false, error: 'bad_pair_code', tip: TIP_PAIR });
  }
  assert.equal(connects, 0);
  assert.equal(called, 0);
});

test('withBoard surfaces CDP connection failures with the setup tip', async () => {
  const connect = async () => {
    throw Object.assign(new Error('cdp_unavailable: ECONNREFUSED'), {
      code: 'cdp_unavailable',
      tip: TIP_CDP,
    });
  };
  const res = await withBoard('K7MP', async () => ({ ok: true }), { connect });
  assert.deepEqual(res, {
    ok: false,
    error: 'cdp_unavailable',
    detail: 'cdp_unavailable: ECONNREFUSED',
    tip: TIP_CDP,
  });

  const plain = await withBoard('K7MP', async () => ({ ok: true }), {
    connect: async () => { throw new Error('boom'); },
  });
  assert.equal(plain.ok, false);
  assert.equal(plain.error, 'cdp_unavailable');
  assert.equal(plain.tip, TIP_CDP);
  assert.equal(plain.detail, 'boom');
});

test('withBoard reports board_not_found with the open board list and closes the browser', async () => {
  const page = makePage({
    title: '[Glint ABCD] Glint Studio',
    rows: [{ pairCode: 'ABCD', focused: true, updatedAt: 7 }],
    live: null,
  });
  const { browser, state } = makeBrowser([page]);
  let called = 0;
  const res = await withBoard('ZZZZ', async () => { called += 1; return { ok: true }; }, {
    connect: async () => browser,
  });
  assert.equal(called, 0);
  assert.equal(state.closeCalls, 1);
  assert.equal(res.ok, false);
  assert.equal(res.error, 'board_not_found');
  assert.equal(res.pairCode, 'ZZZZ');
  assert.equal(res.tip, TIP_PAIR);
  assert.deepEqual(res.boards.map((b) => b.pairCode), ['ABCD']);
});

test('withBoard attaches to the matching board, normalizes the code and always closes', async () => {
  const page = makePage({ title: '[Glint K7MP] Glint Studio', code: 'K7MP' });
  const { browser, state } = makeBrowser([page]);
  let seenUrl;
  let seenPage;
  let seenCode;
  const res = await withBoard(
    ' k7mp ',
    async (p, code) => {
      seenPage = p;
      seenCode = code;
      return { ok: true, pairCode: code, answer: 42 };
    },
    {
      cdpUrl: 'http://127.0.0.1:9333',
      connect: async (url) => { seenUrl = url; return browser; },
    },
  );
  assert.equal(seenUrl, 'http://127.0.0.1:9333');
  assert.equal(seenPage, page);
  assert.equal(seenCode, 'K7MP');
  assert.equal(page.frontCalls, 1);
  assert.equal(state.closeCalls, 1);
  assert.deepEqual(res, { ok: true, pairCode: 'K7MP', answer: 42 });
});

test('withBoard can attach to a board that only exposes itself via evaluate', async () => {
  const page = makePage({ title: 'Glint Studio', code: 'K7MP' });
  const { browser, state } = makeBrowser([page]);
  const res = await withBoard('k7mp', async (p, code) => ({ ok: true, code, samePage: p === page }), {
    connect: async () => browser,
  });
  assert.deepEqual(res, { ok: true, code: 'K7MP', samePage: true });
  assert.equal(state.closeCalls, 1);
});

test('withBoard closes the browser and rethrows when the board callback fails', async () => {
  const page = makePage({ title: '[Glint K7MP] Glint Studio', code: 'K7MP' });
  const { browser, state } = makeBrowser([page]);
  await assert.rejects(
    withBoard('K7MP', async () => { throw new Error('op failed'); }, { connect: async () => browser }),
    /op failed/,
  );
  assert.equal(state.closeCalls, 1);
});
