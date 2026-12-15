/**
 * Session folder validation shared by glint_validate_session.
 * A session is a directory with session.json + the PNGs it references (or
 * bare PNGs when module-format sessions omit the screen list).
 */
import { access, readdir, readFile } from 'node:fs/promises';
import path from 'node:path';

/** Normalize `screens` / legacy `screenshots` into an array of entries. */
export function sessionScreens(session) {
  const raw = session?.screens || session?.screenshots || [];
  if (Array.isArray(raw)) return raw;
  if (typeof raw === 'string') return [raw];
  if (raw && typeof raw === 'object') return [raw];
  return [];
}

/** A screen entry is either a path string or an object with path/file/filename. */
export function screenRef(screen) {
  if (typeof screen === 'string') return screen;
  if (screen && typeof screen === 'object') {
    return screen.path || screen.file || screen.filename || null;
  }
  return null;
}

/**
 * Candidate locations for a screen reference: as given (absolute or relative to
 * the session dir), then its basename in the session dir (Bridge writes
 * basenames; Web may write nested paths).
 */
export function screenCandidates(sessionDir, ref) {
  if (typeof ref !== 'string' || !ref) return [];
  const basename = path.basename(ref);
  if (path.isAbsolute(ref)) {
    const alt = path.join(sessionDir, basename);
    return alt === ref ? [ref] : [ref, alt];
  }
  const direct = path.join(sessionDir, ref);
  const alt = path.join(sessionDir, basename);
  return direct === alt ? [direct] : [direct, alt];
}

function emptyResult(abs, errors) {
  return {
    ok: false,
    dir: abs,
    app: null,
    store: null,
    screenCount: 0,
    resolved: 0,
    errors,
    sessionKeys: [],
  };
}

export async function validateSessionDir(sessionDir) {
  const abs = path.resolve(sessionDir);
  const sessionPath = path.join(abs, 'session.json');

  let raw;
  try {
    await access(sessionPath);
    raw = await readFile(sessionPath, 'utf8');
  } catch (err) {
    return emptyResult(abs, [`cannot read session.json: ${err?.code || err?.message || err}`]);
  }

  let session;
  try {
    session = JSON.parse(raw);
  } catch (err) {
    return emptyResult(abs, [`invalid session.json: ${err?.message || err}`]);
  }
  if (!session || typeof session !== 'object' || Array.isArray(session)) {
    return emptyResult(abs, ['session.json must contain a JSON object']);
  }

  const errors = [];
  if (!session.version && !session.screens && !session.screenshots) {
    errors.push('missing version/screens');
  }

  const screens = sessionScreens(session);
  let resolved = 0;
  for (const screen of screens) {
    const ref = screenRef(screen);
    if (!ref || String(ref).startsWith('data:')) {
      resolved += 1;
      continue;
    }
    let ok = false;
    for (const candidate of screenCandidates(abs, ref)) {
      try {
        await access(candidate);
        ok = true;
        break;
      } catch { /* try next candidate */ }
    }
    if (ok) resolved += 1;
    else errors.push(`missing file: ${ref}`);
  }

  if (!screens.length) {
    const pngs = (await readdir(abs)).filter((f) => /\.png$/i.test(f));
    if (!pngs.length) errors.push('no screens and no PNGs in folder');
    else resolved = pngs.length;
  }

  return {
    ok: errors.length === 0,
    dir: abs,
    app: session.app || null,
    store: session.store || null,
    screenCount: screens.length || resolved,
    resolved,
    errors,
    sessionKeys: Object.keys(session),
  };
}
