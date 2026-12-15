/**
 * Static tool metadata shared by index.js and the test suite.
 */

/** Registered MCP tool names, in ecosystem_info order. */
export const TOOL_NAMES = [
  'glint_init',
  'glint_discover',
  'glint_capture',
  'glint_bridge_crawl',
  'glint_bridge_pass',
  'glint_bridge_launch',
  'glint_bridge_screenshot',
  'glint_bridge_hierarchy',
  'glint_bridge_tap',
  'glint_bridge_scroll',
  'glint_bridge_back',
  'glint_render',
  'glint_validate_session',
  'glint_export',
  'glint_editor_list_boards',
  'glint_editor_state',
  'glint_editor_dispatch',
  'glint_editor_board_pass',
  'glint_ecosystem_info',
];

/**
 * Canvas ops accepted by glint_editor_dispatch.
 * Mirrors CANVAS_AGENT_OPS in Glint-Web (src/utils/canvasAgent.js).
 */
export const EDITOR_OPS = [
  'getEditorState',
  'selectFrame',
  'selectDevice',
  'setDeviceScale',
  'setDeviceAngle',
  'setDeviceMode',
  'setDeviceOrbit',
  'setScreenshot',
  'matchDeviceTransform',
  'remapColors',
  'setBackground',
  'setDeviceBezel',
  'setScreenshotStyle',
  'setText',
  'addText',
  'setLocale',
  'setLocaleText',
  'addGraphic',
  'addShape',
  'clearDecorations',
  'extractTheme',
  'startBlank',
];
