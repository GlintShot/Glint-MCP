import test from 'node:test';
import assert from 'node:assert/strict';
import { EDITOR_OPS, TOOL_NAMES } from '../src/tools.js';

test('TOOL_NAMES lists the 19 registered MCP tools without duplicates', () => {
  assert.equal(TOOL_NAMES.length, 19);
  assert.equal(new Set(TOOL_NAMES).size, TOOL_NAMES.length);
  for (const name of TOOL_NAMES) {
    assert.match(name, /^glint_[a-z_]+$/);
  }
});

test('TOOL_NAMES covers every tool family', () => {
  for (const expected of [
    'glint_init', 'glint_discover', 'glint_capture', 'glint_validate_session',
    'glint_render', 'glint_export', 'glint_ecosystem_info',
    'glint_bridge_crawl', 'glint_bridge_pass', 'glint_bridge_launch',
    'glint_bridge_screenshot', 'glint_bridge_hierarchy', 'glint_bridge_tap',
    'glint_bridge_scroll', 'glint_bridge_back',
    'glint_editor_list_boards', 'glint_editor_state',
    'glint_editor_dispatch', 'glint_editor_board_pass',
  ]) {
    assert.ok(TOOL_NAMES.includes(expected), `missing ${expected}`);
  }
});

test('EDITOR_OPS mirrors the 22 Glint-Web canvas agent ops', () => {
  assert.equal(EDITOR_OPS.length, 22);
  assert.equal(new Set(EDITOR_OPS).size, EDITOR_OPS.length);
  for (const op of [
    'getEditorState', 'selectFrame', 'selectDevice', 'setDeviceScale',
    'setDeviceAngle', 'setDeviceMode', 'setDeviceOrbit', 'setScreenshot',
    'matchDeviceTransform', 'remapColors', 'setBackground', 'setDeviceBezel',
    'setScreenshotStyle', 'setText', 'addText', 'setLocale', 'setLocaleText',
    'addGraphic', 'addShape', 'clearDecorations', 'extractTheme', 'startBlank',
  ]) {
    assert.ok(EDITOR_OPS.includes(op), `missing op ${op}`);
  }
});
