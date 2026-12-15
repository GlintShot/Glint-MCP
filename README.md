# Glint MCP

**MCP server for the Glint screenshot stack** - so Cursor, Claude Code, and other agents can capture real app UI, build store frames, and drive a live Glint Studio board.

Part of [GlintShot](https://github.com/GlintShot). Real screens only - never invent App Store tiles (Guideline 2.3.10).

```
Capture / Bridge  →  session + PNGs  →  render / export ZIP
                                         ↘
                                   Copilot (live Studio board)
```

## What it does

| Mode | When to use | How |
|------|-------------|-----|
| **Headless** | CI, fast ZIP, agent-only | Capture → validate → `glint_render` / `glint_export` |
| **Copilot** | User watches the agent polish | User opens Studio → **Allow agent** → `glint_editor_*` auto-targets their tab (local bridge) |
| **Manual** | Human polish | Glint Studio in the browser (no MCP required) |

## Install

```bash
git clone https://github.com/GlintShot/Glint-MCP.git
cd Glint-MCP
npm install
npx playwright install chromium
```

Run the test suite (no device, CDP or Studio server needed):

```bash
npm test
```

Point MCP at sibling checkouts of [Glint-Capture](https://github.com/GlintShot/Glint-Capture), [Glint-Bridge](https://github.com/GlintShot/Glint-Bridge), and [Glint-Web](https://github.com/GlintShot/Glint-Web) (or set the env paths below).

### Cursor / Claude Code

```json
{
  "mcpServers": {
    "glint": {
      "command": "node",
      "args": ["/ABS/PATH/Glint-MCP/src/index.js"],
      "env": {
        "GLINT_WEB_BASE": "http://127.0.0.1:4173",
        "GLINT_COPILOT_PORT": "9233"
      }
    }
  }
}
```

| Env | Default | Purpose |
|-----|---------|---------|
| `GLINT_CAPTURE_ROOT` | `../Glint-Capture` | Flutter capture package |
| `GLINT_BRIDGE_ROOT` | `../Glint-Bridge` | Android / web bridge |
| `GLINT_WEB_ROOT` | `../Glint-Web` | Headless export |
| `GLINT_WEB_BASE` | `http://127.0.0.1:4173` | Running Studio preview URL |
| `GLINT_COPILOT_PORT` | `9233` | Copilot bridge base port (tries `9233..9240`; `0` = ephemeral) |
| `GLINT_COPILOT_ORIGINS` | - | Extra comma-separated allowed WebSocket origins |
| `GLINT_COPILOT_TIMEOUT_MS` | `180000` | Copilot `dispatch` / `boardPass` timeout |
| `GLINT_COPILOT_STATE_TIMEOUT_MS` | `15000` | Copilot `state` request timeout |
| `GLINT_CDP_URL` | `http://127.0.0.1:9222` | Chrome DevTools URL for Copilot CDP fallback |
| `GLINT_PYTHON` | auto (`python`/`python3`) | Python 3 interpreter for Bridge tools |

## Tools

### Capture & session

| Tool | Purpose |
|------|---------|
| `glint_ecosystem_info` | Paths, modes, quick agent guide |
| `glint_init` / `glint_discover` / `glint_capture` | Flutter Capture |
| `glint_bridge_*` | Android device capture |
| `glint_validate_session` | Validate a session folder |

### Headless export

| Tool | Purpose |
|------|---------|
| `glint_render` | Composite PNGs without a browser |
| `glint_export` | Store ZIP via Studio preview |

### Copilot (live Studio)

| Tool | Purpose |
|------|---------|
| `glint_editor_list_boards` | List Allow-agent tabs + resolved target (bridge, else CDP) |
| `glint_editor_state` | Read frames / texts / transforms from the auto-targeted tab |
| `glint_editor_dispatch` | One canvas op (cursor telepresence); required arg: `op` |
| `glint_editor_board_pass` | Walk all frames (shared scale / angle / style) |

## Copilot (Mode 3)

No board code and no Chrome flags needed.

1. Open **Glint Studio** (Glint-Web), load frames, click **Allow agent**. The tab connects
   automatically to the bridge this MCP server starts on `127.0.0.1`:
   `ws://127.0.0.1:9233/copilot` (base port `GLINT_COPILOT_PORT`, tries `9233..9240`; protocol v2).
2. Call `glint_editor_list_boards`, then `glint_editor_state` / `glint_editor_dispatch` /
   `glint_editor_board_pass`. Tabs **auto-target**: focused+visible → visible/focused → most
   recent activity (headlines, edits, generation). Users never type a `tabId`.
3. **Ambiguity is never guessed.** If two same-tier tabs are equally active (within 1.5s),
   tools return `ambiguous_board` with candidates - ask the user which tab, then pass its
   `tabId` (optional on all four tools; case-insensitive) to pin it.
4. **Pause** stops agent ops (page returns `error: 'paused'`); **Close** disconnects the tab
   (`bye`). If the tab drops mid-request, the call fails with `board_disconnected`; slow tabs
   fail with `timeout`.
5. **CDP fallback:** when no bridge tab is connected, the MCP server uses Chrome DevTools
   instead - start Chrome with `--remote-debugging-port=9222` (or set `GLINT_CDP_URL` / pass
   `cdpUrl`), open Studio, and Allow agent. It discovers tabs through
   `window.__GLINT_COPILOT__.getState()`; no title/code matching.
6. **Never** open a second editor tab - drive the user's connected tab only.

Docs: [Copilot mode](https://glintshot.github.io/Glint-Docs/#/guides/copilot-mode) · [Editor modes](https://glintshot.github.io/Glint-Docs/#/reference/editor-modes)

## Agent rules

1. Prefer Capture / Bridge over inventing screenshots.
2. Soft-launch Capture targets: follow Capture docs (device presets).
3. Do not ask users for Capture API keys.
4. Headless: validate → `glint_export` / `glint_render`.
5. Copilot: no board code. Ask the user to click **Allow agent** → `glint_editor_*` auto-targets
   their focused tab. If the target is `ambiguous_board`, ask which tab; never guess or open a
   second editor tab.
6. Never fabricate UI tiles for store listings.

## Ecosystem

| Repo | Role |
|------|------|
| [Glint-Docs](https://github.com/GlintShot/Glint-Docs) | Guides & golden path |
| [Glint-Web](https://github.com/GlintShot/Glint-Web) | Glint Studio editor & ZIP export |
| [Glint-Capture](https://github.com/GlintShot/Glint-Capture) | Flutter capture |
| [Glint-Bridge](https://github.com/GlintShot/Glint-Bridge) | Android / web capture |
| [Glint-View](https://github.com/GlintShot/Glint-View) | On-device preview |

## License

MIT
