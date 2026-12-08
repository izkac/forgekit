/**
 * Quality gate configuration resolution.
 *
 * Precedence (highest first):
 *   1. Hard project kill switch: `.forge/config.json` → `quality.enabled === false`
 *      (cannot be re-enabled by checkout-local or session preferences)
 *   2. Per-session override (`session.preferencesOverride.quality`)
 *   3. Checkout-local preference (`.forge/preferences.local.json` → `quality`)
 *   4. Project config (`.forge/config.json` → `quality`)
 *   5. Pace preset defaults (`thorough`/`standard` → `auto`, `brisk`/`lite` → `report-only`)
 *
 * Invalid config values emit a warning and fall back to built-in defaults rather
 * than silently disabling quality checks.
 */

import path from 'node:path';

import { loadProjectConfig } from './config.mjs';
import { loadLocalPreferences, resolveEffectivePreferences } from './preferences.mjs';
import { DEFAULT_THRESHOLDS } from './quality.mjs';

export const CLEANUP_MODES = Object.freeze(['auto', 'report-only', 'off']);

/**
 * @param {unknown} value
 * @returns {value is Record<string, unknown>}
 */
function isPlainObj(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

/**
 * Validate a positive integer threshold from config, falling back on invalid values.
 * @param {unknown} raw
 * @param {number} fallback
 * @param {number} minVal
 * @param {string} key
 * @param {(msg: string) => void} warn
 * @returns {number}
 */
function parseIntThreshold(raw, fallback, minVal, key, warn) {
  if (raw === undefined) return fallback;
  if (typeof raw === 'number' && Number.isInteger(raw) && raw >= minVal) return raw;
  warn(`[forge] Invalid quality.${key} (${JSON.stringify(raw)}) in .forge/config.json — falling back to ${fallback}.`);
  return fallback;
}

/**
 * Validate a cleanup mode string, or return null if unset/invalid.
 * @param {unknown} raw
 * @param {string} source
 * @param {(msg: string) => void} warn
 * @returns {'auto' | 'report-only' | 'off' | null}
 */
function parseCleanupMode(raw, source, warn) {
  if (raw === undefined) return null;
  if (typeof raw === 'string' && CLEANUP_MODES.includes(raw)) {
    return /** @type {'auto' | 'report-only' | 'off'} */ (raw);
  }
  warn(
    `[forge] Invalid quality.cleanup (${JSON.stringify(raw)}) in ${source} — expected ${CLEANUP_MODES.join('|')}; falling back to default.`,
  );
  return null;
}

/**
 * Resolve effective quality configuration for a project + session.
 *
 * @param {{
 *   cwd: string,
 *   forgeDir?: string,
 *   session?: Record<string, any> | null,
 *   signalText?: string,
 *   warn?: (msg: string) => void,
 * }} opts
 */
export function resolveQualityConfig(opts) {
  const cwd = opts.cwd;
  const forgeDir = opts.forgeDir ?? path.join(cwd, '.forge');
  const session = opts.session ?? null;
  const warn = opts.warn ?? ((msg) => process.stderr.write(`${msg}\n`));

  const projectConfig = loadProjectConfig(cwd);
  const rawQuality = projectConfig?.quality;
  const proj = isPlainObj(rawQuality) ? rawQuality : {};

  if (rawQuality !== undefined && !isPlainObj(rawQuality)) {
    warn('[forge] Invalid quality block in .forge/config.json (expected object) — using defaults.');
  }

  // Enabled flag (default true when omitted; invalid non-boolean warns and defaults true)
  let enabled = true;
  if (proj.enabled !== undefined) {
    if (typeof proj.enabled === 'boolean') {
      enabled = proj.enabled;
    } else {
      warn(`[forge] Invalid quality.enabled (${JSON.stringify(proj.enabled)}) in .forge/config.json — falling back to true.`);
    }
  }

  // Thresholds & exclude globs
  const minSloc = parseIntThreshold(proj.minSloc, DEFAULT_THRESHOLDS.minSloc, 0, 'minSloc', warn);
  const maxCyclomaticActionable = parseIntThreshold(
    proj.maxCyclomaticActionable,
    DEFAULT_THRESHOLDS.maxCyclomaticActionable,
    2,
    'maxCyclomaticActionable',
    warn,
  );
  const duplicateWindow = parseIntThreshold(
    proj.duplicateWindow,
    DEFAULT_THRESHOLDS.duplicateWindow,
    3,
    'duplicateWindow',
    warn,
  );

  const hotspotCyclomatic = parseIntThreshold(proj.hotspotCyclomatic, DEFAULT_THRESHOLDS.hotspotCyclomatic, 2, 'hotspotCyclomatic', warn);
  const hotspotSloc = parseIntThreshold(proj.hotspotSloc, DEFAULT_THRESHOLDS.hotspotSloc, 10, 'hotspotSloc', warn);
  const hotspotGrowthSloc = parseIntThreshold(proj.hotspotGrowthSloc, DEFAULT_THRESHOLDS.hotspotGrowthSloc, 1, 'hotspotGrowthSloc', warn);

  /** @type {string[]} */
  let exclude = [];
  if (proj.exclude !== undefined) {
    if (Array.isArray(proj.exclude) && proj.exclude.every((x) => typeof x === 'string')) {
      exclude = proj.exclude.map((x) => x.trim()).filter(Boolean);
    } else {
      warn('[forge] Invalid quality.exclude in .forge/config.json (expected string[]) — falling back to [].');
    }
  }

  const thresholds = {
    ...DEFAULT_THRESHOLDS,
    minSloc,
    maxCyclomaticActionable,
    duplicateWindow,
    hotspotCyclomatic,
    hotspotSloc,
    hotspotGrowthSloc,
  };

  // Hard project off-switch: local/session prefs cannot resurrect a disabled project gate.
  if (!enabled) {
    return {
      enabled: false,
      measure: false,
      cleanup: /** @type {'off'} */ ('off'),
      source: 'project.config(disabled)',
      thresholds,
      exclude,
    };
  }

  // Pace preset default
  const prefs = resolveEffectivePreferences({ cwd, forgeDir, session, signalText: opts.signalText });
  const presetCleanup = parseCleanupMode(prefs.effective?.quality?.cleanup, 'preset', warn) ?? 'auto';

  // Project cleanup overrides preset; local prefs override project; session override wins highest.
  const projectCleanup = parseCleanupMode(proj.cleanup, '.forge/config.json', warn);
  const { local } = loadLocalPreferences({ cwd, forgeDir });
  const localQuality = isPlainObj(local?.quality) ? local.quality : null;
  const localCleanup = localQuality ? parseCleanupMode(localQuality.cleanup, 'preferences.local.json', warn) : null;
  const sessQuality = isPlainObj(session?.preferencesOverride?.quality) ? session.preferencesOverride.quality : null;
  const sessionCleanup = sessQuality ? parseCleanupMode(sessQuality.cleanup, 'session.preferencesOverride', warn) : null;

  const cleanup = sessionCleanup ?? localCleanup ?? projectCleanup ?? presetCleanup;
  const source = sessionCleanup
    ? 'session.preferencesOverride'
    : localCleanup
      ? 'preferences.local.json'
      : projectCleanup
        ? '.forge/config.json'
        : `preset(${prefs.resolvedPace})`;

  return {
    enabled: true,
    measure: true,
    cleanup,
    source,
    thresholds,
    exclude,
  };
}
