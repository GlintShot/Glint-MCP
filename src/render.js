/**
 * Pure command/response helpers for glint_render and glint_export.
 *
 * The actual work happens in sibling Glint-Web scripts:
 *   scripts/render.mjs          (design.json + PNGs -> ZIP, no browser)
 *   scripts/headless-export.mjs (session + Studio preview -> ZIP, Playwright)
 */
import path from 'node:path';

export const RENDER_TIMEOUT_MS = 60_000;
// headless-export waits up to 90s for the preview page and 180s for export.
export const EXPORT_TIMEOUT_MS = 300_000;

/**
 * Parse the pretty-printed JSON object that render.mjs/headless-export.mjs
 * append to stdout with --json. Earlier lines (`rendered ...`, `Wrote ...`)
 * are ignored; nested lines are indented so they never start with `{`.
 */
export function parseTrailingJson(stdout) {
  const lines = String(stdout ?? '').split(/\r?\n/);
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    if (!lines[i].startsWith('{')) continue;
    try {
      const parsed = JSON.parse(lines.slice(i).join('\n').trim());
      if (parsed && typeof parsed === 'object') return parsed;
    } catch { /* not the start of the JSON block; keep scanning */ }
  }
  return null;
}

/**
 * Normalize design screenshots to absolute paths (relative ones resolve against
 * the MCP process cwd) and build the render.mjs command. render.mjs resolves
 * each entry against `--screenshots`; absolute entries avoid mixed relative
 * bases when screenshots live in different folders.
 */
export function buildRenderInvocation({
  design,
  designPath,
  out = 'glint.zip',
  webRoot,
  cwd = process.cwd(),
}) {
  const screenshots = (Array.isArray(design?.screenshots) ? design.screenshots : [])
    .filter((s) => typeof s === 'string' && s.trim())
    .map((s) => path.resolve(cwd, s));
  const normalizedDesign = { ...design, screenshots };
  const screenshotsDir = screenshots.length ? path.dirname(screenshots[0]) : cwd;
  const outPath = path.resolve(cwd, out);

  return {
    design: normalizedDesign,
    screenshotsDir,
    outPath,
    args: [
      path.join(webRoot, 'scripts', 'render.mjs'),
      '--design', designPath,
      '--screenshots', screenshotsDir,
      '--out', outPath,
      '--json',
    ],
  };
}

/** Build the headless-export.mjs command for glint_export. */
export function buildExportInvocation({
  sessionDir,
  template = 'blink-play',
  out = 'glint.zip',
  layout = 'flat',
  locale = 'en-US',
  app = 'glint',
  base = 'http://127.0.0.1:4173',
  webRoot,
  cwd = process.cwd(),
}) {
  const outPath = path.resolve(cwd, out);

  return {
    outPath,
    args: [
      path.join(webRoot, 'scripts', 'headless-export.mjs'),
      '--session', path.resolve(cwd, sessionDir),
      '--template', template,
      '--out', outPath,
      '--layout', layout,
      '--locale', locale,
      '--app', app,
      '--base', base,
      '--json',
    ],
  };
}
