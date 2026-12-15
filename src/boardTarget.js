/**
 * Auto-target resolution for Glint Studio Copilot tabs.
 *
 * Pure helpers shared by the local WebSocket bridge and the Chrome CDP
 * fallback. A board row carries:
 *   {tabId, title, href, enabled, paused, focused, visible, lastActiveAt,
 *    lastEditedAt, templateId, templateName, frameCount, generation,
 *    transport: 'ws' | 'cdp', connectedAt?}
 *
 * Users never type a board code. Agents auto-target the tab the user is
 * working in: focused+visible → visible/focused → most recent activity.
 * Equally active tabs are reported as ambiguous instead of guessed.
 */

/** Same-tier boards whose newest activity is closer than this are ambiguous. */
export const AMBIGUITY_WINDOW_MS = 1500;

export const TIP_NO_BOARD =
  'Open Glint Studio, click Allow agent, and keep that tab open. The tab connects automatically to the running Glint MCP bridge. Optional fallback: start Chrome with --remote-debugging-port=9222 and open Studio.';

export const TIP_BOARD_NOT_FOUND =
  'No connected Glint tab has that tabId. Users never type tabIds - omit tabId to auto-target the tab the user is working in, or call glint_editor_list_boards.';

export const TIP_AMBIGUOUS_BOARD =
  'Two or more Glint tabs are equally active, so auto-target will not guess. Ask the user which tab they are working in, or pass one of the candidate tabIds.';

const num = (value) => {
  const n = Number(value);
  return Number.isFinite(n) ? n : 0;
};

/** Normalize a tabId for comparisons (trim + case-insensitive). */
export function normalizeTabId(value) {
  return String(value ?? '').trim().toLowerCase();
}

/** Keep the display form of a tabId from page/server input. */
export function cleanTabId(value) {
  return String(value ?? '').trim();
}

/** Paused boards are still targetable; only explicitly disabled ones are not. */
export function isTargetable(board) {
  return !!board && board.enabled !== false;
}

export function boardTier(board) {
  const focused = Boolean(board?.focused);
  const visible = Boolean(board?.visible);
  if (focused && visible) return 3;
  if (focused || visible) return 2;
  return 0;
}

/** Most recent activity timestamp, used for the ambiguity window. */
export function boardActivity(board) {
  return Math.max(num(board?.lastActiveAt), num(board?.lastEditedAt));
}

export function reasonForTier(tier) {
  if (tier === 3) return 'focused';
  if (tier === 2) return 'visible';
  return 'recent';
}

export function compareBoards(a, b) {
  const tier = boardTier(b) - boardTier(a);
  if (tier !== 0) return tier;
  const active = num(b?.lastActiveAt) - num(a?.lastActiveAt);
  if (active !== 0) return active;
  const edited = num(b?.lastEditedAt) - num(a?.lastEditedAt);
  if (edited !== 0) return edited;
  const generation = num(b?.generation) - num(a?.generation);
  if (generation !== 0) return generation;
  const connected = num(b?.connectedAt) - num(a?.connectedAt);
  if (connected !== 0) return connected;
  return String(a?.tabId || '').localeCompare(String(b?.tabId || ''));
}

/** Rank boards for listings: focused+visible → visible/focused → recent. */
export function sortBoards(boards) {
  return [...(boards || [])].filter(Boolean).sort(compareBoards);
}

/**
 * Resolve which board the agent should drive.
 *
 * @param {Array<object>} boards
 * @param {{tabId?: string}} [options] explicit tabId pins a tab (case-insensitive)
 * @returns {{ok:true, board:object, reason:string} |
 *   {ok:false, error:'no_board'|'board_not_found'|'ambiguous_board', boards?:Array, candidates?:Array, tabId?:string, tip:string}}
 */
export function resolveTarget(boards, { tabId } = {}) {
  const all = sortBoards(boards);
  const wanted = normalizeTabId(tabId);

  // 1. Explicit tabId: exact (case-insensitive trim) match, skip auto-target.
  if (wanted) {
    const match = all.find((board) => normalizeTabId(board.tabId) === wanted);
    if (!match) {
      return {
        ok: false,
        error: 'board_not_found',
        tabId: cleanTabId(tabId),
        boards: all,
        tip: TIP_BOARD_NOT_FOUND,
      };
    }
    return { ok: true, board: match, reason: 'explicit' };
  }

  // 2. Candidates are enabled boards; paused boards remain candidates.
  const candidates = all.filter(isTargetable);
  if (candidates.length === 0) {
    return { ok: false, error: 'no_board', boards: [], tip: TIP_NO_BOARD };
  }

  // 3. A single candidate is unambiguous even when its timestamps are stale.
  if (candidates.length === 1) {
    return { ok: true, board: candidates[0], reason: 'only_board' };
  }

  // 4. Rank by tier, then activity/edit recency, generation and connect time.
  const [first, second] = candidates;
  const firstTier = boardTier(first);

  // 5. Never guess between equally active tabs in the same tier.
  if (
    firstTier === boardTier(second) &&
    Math.abs(boardActivity(first) - boardActivity(second)) < AMBIGUITY_WINDOW_MS
  ) {
    return {
      ok: false,
      error: 'ambiguous_board',
      candidates: [first, second],
      boards: all,
      tip: TIP_AMBIGUOUS_BOARD,
    };
  }

  return { ok: true, board: first, reason: reasonForTier(firstTier) };
}
