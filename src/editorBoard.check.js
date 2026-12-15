/**
 * Sanity check for the CDP fallback helpers (no live Chrome required).
 * Run: node src/editorBoard.check.js
 */
import assert from 'node:assert/strict';
import { DEFAULT_CDP, TIP_CDP, withCdpBoard } from './editorBoard.js';

assert.match(DEFAULT_CDP, /^https?:\/\//);
assert.ok(TIP_CDP.includes('remote-debugging-port'));

function fakeBrowser(pages = []) {
  return {
    contexts: () => [{ pages: () => pages }],
    close: async () => {},
  };
}

// Connect failures surface as structured cdp_unavailable errors.
const unavailable = await withCdpBoard(
  {
    connect: async () => {
      throw Object.assign(new Error('cdp_unavailable: ECONNREFUSED'), {
        code: 'cdp_unavailable',
        tip: TIP_CDP,
      });
    },
  },
  async () => ({ ok: true }),
);
assert.equal(unavailable.ok, false);
assert.equal(unavailable.error, 'cdp_unavailable');
assert.equal(unavailable.transport, 'none');

// No live Allow-agent tab -> no_board with the resolver tip.
const noBoard = await withCdpBoard({ connect: async () => fakeBrowser([]) }, async () => ({ ok: true }));
assert.equal(noBoard.ok, false);
assert.equal(noBoard.error, 'no_board');
assert.ok(noBoard.tip.includes('Allow agent'));

console.log('editorBoard.check: ok');
