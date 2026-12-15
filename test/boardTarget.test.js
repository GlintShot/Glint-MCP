import test from 'node:test';
import assert from 'node:assert/strict';
import {
  AMBIGUITY_WINDOW_MS,
  TIP_AMBIGUOUS_BOARD,
  TIP_BOARD_NOT_FOUND,
  TIP_NO_BOARD,
  boardActivity,
  boardTier,
  compareBoards,
  isTargetable,
  normalizeTabId,
  resolveTarget,
  sortBoards,
} from '../src/boardTarget.js';

function board(overrides = {}) {
  return {
    tabId: 'tab-1a2b3c4d',
    title: 'Glint Studio',
    href: 'http://localhost:4173/',
    enabled: true,
    paused: false,
    focused: false,
    visible: false,
    lastActiveAt: 0,
    lastEditedAt: 0,
    templateId: 'blink-play',
    templateName: 'Blink Play',
    frameCount: 3,
    generation: 1,
    transport: 'ws',
    ...overrides,
  };
}

test('board helpers rank tiers, activity and targetability', () => {
  assert.equal(boardTier(board({ focused: true, visible: true })), 3);
  assert.equal(boardTier(board({ focused: true, visible: false })), 2);
  assert.equal(boardTier(board({ focused: false, visible: true })), 2);
  assert.equal(boardTier(board({ focused: false, visible: false })), 0);
  assert.equal(boardTier(undefined), 0);

  assert.equal(boardActivity(board({ lastActiveAt: 100, lastEditedAt: 500 })), 500);
  assert.equal(boardActivity(board({ lastActiveAt: 700, lastEditedAt: 500 })), 700);
  assert.equal(boardActivity(board()), 0);
  assert.equal(boardActivity(undefined), 0);

  assert.equal(isTargetable(board()), true);
  assert.equal(isTargetable(board({ paused: true })), true);
  assert.equal(isTargetable(board({ enabled: false })), false);
  assert.equal(isTargetable(null), false);

  assert.equal(normalizeTabId('  Tab-1A2B '), 'tab-1a2b');
  assert.equal(normalizeTabId(undefined), '');
  assert.equal(AMBIGUITY_WINDOW_MS, 1500);
  assert.ok(TIP_NO_BOARD.includes('Allow agent'));
  assert.ok(TIP_BOARD_NOT_FOUND.includes('omit tabId'));
  assert.ok(TIP_AMBIGUOUS_BOARD.includes('Ask the user'));
});

test('single enabled tab resolves as only_board (including paused tabs)', () => {
  const paused = board({ paused: true, lastActiveAt: 1 });
  const res = resolveTarget([paused]);
  assert.equal(res.ok, true);
  assert.equal(res.board.tabId, 'tab-1a2b3c4d');
  assert.equal(res.reason, 'only_board');
  assert.equal(res.board, paused);
});

test('explicit tabId matches case-insensitively and wins over focused tabs', () => {
  const focused = board({ tabId: 'tab-aaaa', title: 'Focused', focused: true, visible: true, lastActiveAt: 9000 });
  const other = board({ tabId: 'tab-bbbb', title: 'Other', focused: false, visible: true, lastActiveAt: 1000 });
  const res = resolveTarget([focused, other], { tabId: ' TAB-BBBB ' });
  assert.equal(res.ok, true);
  assert.equal(res.board.tabId, 'tab-bbbb');
  assert.equal(res.board.title, 'Other');
  assert.equal(res.reason, 'explicit');

  // An explicit tabId can pin a board that is not a candidate (Allow agent off).
  const disabled = board({ tabId: 'tab-off', enabled: false });
  const pinned = resolveTarget([focused, disabled], { tabId: 'tab-off' });
  assert.equal(pinned.ok, true);
  assert.equal(pinned.board.tabId, 'tab-off');
  assert.equal(pinned.reason, 'explicit');

  // Whitespace-only tabId means "auto-target".
  const auto = resolveTarget([board({ paused: true })], { tabId: '   ' });
  assert.equal(auto.ok, true);
  assert.equal(auto.reason, 'only_board');
});

test('unknown explicit tabId returns board_not_found with the ranked board list', () => {
  const boards = [
    board({ tabId: 'tab-a', focused: true, visible: true, lastActiveAt: 5000 }),
    board({ tabId: 'tab-b', lastActiveAt: 1000 }),
  ];
  const res = resolveTarget(boards, { tabId: ' tab-zzz ' });
  assert.equal(res.ok, false);
  assert.equal(res.error, 'board_not_found');
  assert.equal(res.tabId, 'tab-zzz');
  assert.deepEqual(res.boards.map((b) => b.tabId), ['tab-a', 'tab-b']);
  assert.equal(res.tip, TIP_BOARD_NOT_FOUND);
});

test('no enabled boards returns no_board with empty boards and the setup tip', () => {
  const res = resolveTarget([
    board({ tabId: 'tab-a', enabled: false, focused: true, visible: true, lastActiveAt: 9999 }),
    board({ tabId: 'tab-b', enabled: false }),
  ]);
  assert.deepEqual(res, { ok: false, error: 'no_board', boards: [], tip: TIP_NO_BOARD });
  assert.deepEqual(resolveTarget([]), { ok: false, error: 'no_board', boards: [], tip: TIP_NO_BOARD });
  assert.deepEqual(resolveTarget(), { ok: false, error: 'no_board', boards: [], tip: TIP_NO_BOARD });
});

test('focused+visible beats a much more recently visible tab', () => {
  const focused = board({ tabId: 'tab-focus', focused: true, visible: true, lastActiveAt: 100 });
  const visible = board({ tabId: 'tab-visible', focused: false, visible: true, lastActiveAt: 99_999 });
  const recent = board({ tabId: 'tab-recent', focused: false, visible: false, lastActiveAt: 99_999 });
  const res = resolveTarget([visible, recent, focused]);
  assert.equal(res.ok, true);
  assert.equal(res.board.tabId, 'tab-focus');
  assert.equal(res.reason, 'focused');
});

test('tier 2 boards resolve with reason visible and beat recent tabs', () => {
  const visible = board({ tabId: 'tab-visible', focused: false, visible: true, lastActiveAt: 100 });
  const recent = board({ tabId: 'tab-recent', focused: false, visible: false, lastActiveAt: 99_999 });
  const res = resolveTarget([recent, visible]);
  assert.equal(res.ok, true);
  assert.equal(res.board.tabId, 'tab-visible');
  assert.equal(res.reason, 'visible');

  // focused-only is also tier 2 (spec: tier 2 -> reason 'visible')
  const focusedOnly = board({ tabId: 'tab-focused', focused: true, visible: false, lastActiveAt: 200 });
  const res2 = resolveTarget([recent, focusedOnly]);
  assert.equal(res2.ok, true);
  assert.equal(res2.board.tabId, 'tab-focused');
  assert.equal(res2.reason, 'visible');
});

test('newest activity wins when the top two are at least 1500ms apart', () => {
  const older = board({ tabId: 'tab-old', lastActiveAt: 5000 });
  const newer = board({ tabId: 'tab-new', lastActiveAt: 10_000 });
  const res = resolveTarget([older, newer]);
  assert.equal(res.ok, true);
  assert.equal(res.board.tabId, 'tab-new');
  assert.equal(res.reason, 'recent');

  // Exactly 1500ms apart is outside the ambiguity window (strictly < 1500 is ambiguous).
  const edgeOld = board({ tabId: 'tab-edge-old', lastActiveAt: 8500 });
  const edgeNew = board({ tabId: 'tab-edge-new', lastActiveAt: 10_000 });
  const edge = resolveTarget([edgeOld, edgeNew]);
  assert.equal(edge.ok, true);
  assert.equal(edge.board.tabId, 'tab-edge-new');
});

test('equally active same-tier tabs return ambiguous_board instead of guessing', () => {
  const a = board({ tabId: 'tab-a', focused: true, visible: true, lastActiveAt: 10_000 });
  const b = board({ tabId: 'tab-b', focused: true, visible: true, lastActiveAt: 9500 });
  const res = resolveTarget([b, a]);
  assert.equal(res.ok, false);
  assert.equal(res.error, 'ambiguous_board');
  assert.deepEqual(res.candidates.map((c) => c.tabId), ['tab-a', 'tab-b']);
  assert.deepEqual(res.boards.map((c) => c.tabId), ['tab-a', 'tab-b']);
  assert.equal(res.tip, TIP_AMBIGUOUS_BOARD);

  // 1000ms apart is inside the window; using lastEditedAt as the newer activity also counts.
  const edited = board({ tabId: 'tab-c', focused: true, visible: true, lastActiveAt: 8000, lastEditedAt: 9900 });
  const editedRes = resolveTarget([a, edited]);
  assert.equal(editedRes.ok, false);
  assert.equal(editedRes.error, 'ambiguous_board');
  assert.deepEqual(editedRes.candidates.map((c) => c.tabId), ['tab-a', 'tab-c']);

  // Same tier but different tiers do not trigger ambiguity.
  const tier2 = board({ tabId: 'tab-d', focused: false, visible: true, lastActiveAt: 10_000 });
  const tierRes = resolveTarget([a, tier2]);
  assert.equal(tierRes.ok, true);
  assert.equal(tierRes.board.tabId, 'tab-a');
  assert.equal(tierRes.reason, 'focused');
});

test('lastEditedAt breaks ties when lastActiveAt is equal or missing', () => {
  const editedMore = board({ tabId: 'tab-edit', lastActiveAt: 0, lastEditedAt: 9000 });
  const editedLess = board({ tabId: 'tab-stale', lastActiveAt: 0, lastEditedAt: 5000 });
  const res = resolveTarget([editedLess, editedMore]);
  assert.equal(res.ok, true);
  assert.equal(res.board.tabId, 'tab-edit');
  assert.equal(res.reason, 'recent');

  // Equal lastActiveAt, newer lastEditedAt > window -> wins without ambiguity.
  const a = board({ tabId: 'tab-a', lastActiveAt: 5000, lastEditedAt: 9000 });
  const b = board({ tabId: 'tab-b', lastActiveAt: 5000, lastEditedAt: 5000 });
  const res2 = resolveTarget([b, a]);
  assert.equal(res2.ok, true);
  assert.equal(res2.board.tabId, 'tab-a');
});

test('sortBoards ranks listings and uses generation, connectedAt and tabId tiebreakers', () => {
  const boards = [
    board({ tabId: 'tab-recent', lastActiveAt: 500 }),
    board({ tabId: 'tab-focused', focused: true, visible: true, lastActiveAt: 100 }),
    board({ tabId: 'tab-visible', visible: true, lastActiveAt: 200 }),
    board({ tabId: 'tab-newest', lastActiveAt: 900 }),
  ];
  const sorted = sortBoards(boards);
  assert.deepEqual(sorted.map((b) => b.tabId), ['tab-focused', 'tab-visible', 'tab-newest', 'tab-recent']);
  assert.deepEqual(boards.map((b) => b.tabId), ['tab-recent', 'tab-focused', 'tab-visible', 'tab-newest']);

  const tie = [
    board({ tabId: 'tab-b', generation: 2, connectedAt: 100 }),
    board({ tabId: 'tab-a', generation: 2, connectedAt: 100 }),
    board({ tabId: 'tab-c', generation: 3, connectedAt: 50 }),
    board({ tabId: 'tab-d', generation: 1, connectedAt: 999 }),
  ];
  assert.deepEqual(sortBoards(tie).map((b) => b.tabId), ['tab-c', 'tab-a', 'tab-b', 'tab-d']);
  assert.deepEqual(sortBoards(), []);
  assert.ok(compareBoards(tie[2], tie[0]) < 0);
});
