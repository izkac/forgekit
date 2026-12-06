#!/usr/bin/env node
/**
 * Planning engine resolution + scaffolding for forgekit.
 *
 * Engines:
 *   openspec — vendor OpenSpec CLI (`openspec/changes/<name>/`)
 *   specs    — built-in markdown engine (`specs/changes/<name>/`), same inner
 *              layout as OpenSpec so phases / archive→ADR / later migration
 *              stay compatible.
 *
 * User default:  ~/.forgekit/config.json  → { plan: { engine } }
 * Project:       <repo>/.forge/config.json → { plan: { engine, dir } }
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import {
  loadProjectConfig,
  loadUserConfig,
  saveProjectConfig,
  saveUserConfig,
} from './config.mjs';

export const PLAN_ENGINES = Object.freeze(['openspec', 'specs']);
export const DEFAULT_SPECS_DIR = 'specs';
/** Default OpenSpec engine root (symmetric with DEFAULT_SPECS_DIR). */
export const DEFAULT_OPENSPEC_DIR = 'openspec';

export const OPENSPEC_PACKAGE = '@fission-ai/openspec';
export const OPENSPEC_INSTALL_CMD = `npm install -g ${OPENSPEC_PACKAGE}`;

/**
 * Relative engine-root path inside the repo (no `..`, no absolute).
 * @param {string} dir
 * @returns {string}
 */
export function normalizePlanDir(dir) {
  const cleaned = String(dir ?? '')
    .trim()
    .replace(/\\/g, '/')
    .replace(/^\.\/+/, '')
    .replace(/\/+$/, '');
  if (!cleaned) {
    throw new Error('plan.dir must be a non-empty relative path (e.g. specs or openspec)');
  }
  if (path.isAbsolute(cleaned) || cleaned.startsWith('/') || cleaned.includes('..')) {
    throw new Error(
      `plan.dir must be a relative path within the repo (got: ${dir}). Example: openspec`,
    );
  }
  return cleaned;
}

/**
 * @param {unknown} value
 * @returns {{ engine?: string, dir?: string } | null}
 */
function asPlan(value) {
  if (!value || typeof value !== 'object') return null;
  return /** @type {{ engine?: string, dir?: string }} */ (value);
}

/**
 * @param {string} engine
 */
export function assertPlanEngine(engine) {
  if (!PLAN_ENGINES.includes(engine)) {
    throw new Error(`Unknown plan engine: ${engine}. Known: ${PLAN_ENGINES.join(', ')}`);
  }
  return engine;
}

/**
 * @param {string} cwd
 * @returns {boolean}
 */
export function hasOpenSpecConfig(cwd) {
  return fs.existsSync(path.join(cwd, 'openspec', 'config.yaml'));
}

/**
 * @param {string} [home]
 * @returns {string | null}
 */
export function loadUserPlanEngine(home = os.homedir()) {
  const cfg = loadUserConfig(home);
  const engine = asPlan(cfg.plan)?.engine;
  return PLAN_ENGINES.includes(engine) ? engine : null;
}

/**
 * Merge { plan: { engine } } into ~/.forgekit/config.json, preserving other keys.
 * @param {string} engine
 * @param {string} [home]
 */
export function saveUserPlanEngine(engine, home = os.homedir()) {
  assertPlanEngine(engine);
  return saveUserConfig({ plan: { engine } }, home);
}

/**
 * Merge { plan: { engine, dir? } } into <cwd>/.forge/config.json, preserving adr etc.
 * @param {string} cwd
 * @param {{ engine: string, dir?: string }} plan
 */
export function writeProjectPlanConfig(cwd, plan) {
  assertPlanEngine(plan.engine);
  const current = loadProjectConfig(cwd);
  const curPlan = asPlan(current.plan);
  /** @type {{ engine: string, dir?: string }} */
  const nextPlan = { engine: plan.engine };
  if (plan.engine === 'specs') {
    nextPlan.dir = normalizePlanDir(plan.dir ?? curPlan?.dir ?? DEFAULT_SPECS_DIR);
  } else if (plan.dir) {
    // Optional override when recording openspec (rarely needed).
    nextPlan.dir = normalizePlanDir(plan.dir);
  }
  return saveProjectConfig(cwd, { plan: nextPlan }, { replaceKeys: ['plan'] });
}

/**
 * Effective plan engine for a project.
 *
 * Precedence: project config → openspec/config.yaml detection → user default
 * → 'openspec'.
 *
 * @param {string} cwd
 * @param {{ home?: string, useUserDefault?: boolean }} [opts]
 * @returns {{ engine: string, dir: string, source: string }}
 */
export function resolveProjectPlanEngine(cwd, opts = {}) {
  const project = loadProjectConfig(cwd);
  const projectPlan = asPlan(project.plan);
  if (projectPlan && PLAN_ENGINES.includes(projectPlan.engine)) {
    const fallbackDir =
      projectPlan.engine === 'openspec' ? DEFAULT_OPENSPEC_DIR : DEFAULT_SPECS_DIR;
    return {
      engine: /** @type {string} */ (projectPlan.engine),
      dir: projectPlan.dir ?? fallbackDir,
      source: 'project',
    };
  }
  if (hasOpenSpecConfig(cwd)) {
    return { engine: 'openspec', dir: DEFAULT_OPENSPEC_DIR, source: 'detected' };
  }
  if (opts.useUserDefault !== false) {
    const userEngine = loadUserPlanEngine(opts.home);
    if (userEngine) {
      return {
        engine: userEngine,
        dir: userEngine === 'openspec' ? DEFAULT_OPENSPEC_DIR : DEFAULT_SPECS_DIR,
        source: 'user',
      };
    }
  }
  return { engine: 'openspec', dir: DEFAULT_OPENSPEC_DIR, source: 'default' };
}

const SPECS_README = (dir) => `# \`${dir}/\` — Forge specs (built-in planning engine)

OpenSpec-compatible change tracking without the OpenSpec CLI. Same **format**
as OpenSpec (proposal / design / tasks / delta specs / main catalog). Managed
by the Forge workflow (see the \`forge\` skill, \`phases/plan-specs.md\`).

\`\`\`
${dir}/
  specs/<capability>/spec.md          # source of truth (current behavior)
  changes/<change-name>/
    proposal.md                       # Why / What Changes / Capabilities / Impact
    design.md                         # optional — context, decisions, risks
    tasks.md                          # ## groups with - [ ] task checkboxes
    specs/<capability>/spec.md        # DELTA specs (ADDED / MODIFIED / REMOVED)
  changes/archive/YYYY-MM-DD-<change-name>/
\`\`\`

Conventions (kept identical to OpenSpec so migration stays trivial):

- One change per unit of substantial work; kebab-case change names.
- Delta specs live under \`changes/<name>/specs/\` — **not** a \`deltas/\` folder.
- \`tasks.md\` uses \`##\` section groups and \`- [ ]\` checkboxes; Forge counts
  and reviews per group.
- On archive (\`forge change archive\`), deltas merge into \`${dir}/specs/\`, then
  the change folder moves under \`changes/archive/\`.

Switching from OpenSpec without moving files: set
\`.forge/config.json\` → \`{ "plan": { "engine": "specs", "dir": "openspec" } }\`
(or \`forge init --no-openspec --plan-dir openspec\`).

Migrating the other way: run \`openspec init\`, keep using the same tree if
\`dir\` already points at \`openspec/\`.
`;

/**
 * Scaffold the specs engine directory structure.
 * @param {string} cwd
 * @param {{ dir?: string, force?: boolean }} [opts]
 */
export function scaffoldSpecs(cwd, opts = {}) {
  const dir = normalizePlanDir(opts.dir ?? DEFAULT_SPECS_DIR);
  /** @type {{ file: string, status: string }[]} */
  const files = [];

  const ensureDir = (rel) => {
    fs.mkdirSync(path.join(cwd, ...rel.split('/')), { recursive: true });
  };
  const writeFile = (rel, body) => {
    const dest = path.join(cwd, ...rel.split('/'));
    if (fs.existsSync(dest) && !opts.force) {
      files.push({ file: rel, status: 'skipped' });
      return;
    }
    fs.writeFileSync(dest, body, 'utf8');
    files.push({ file: rel, status: 'written' });
  };

  ensureDir(`${dir}/changes/archive`);
  ensureDir(`${dir}/specs`);
  writeFile(`${dir}/README.md`, SPECS_README(dir));
  writeFile(`${dir}/changes/archive/.gitkeep`, '');
  writeFile(`${dir}/specs/.gitkeep`, '');

  return { dir, files };
}

/**
 * @returns {{ ok: boolean, version: string | null }}
 */
export function checkOpenSpecCliQuick(runCommand) {
  const run =
    runCommand ??
    ((cmd, args) => {
      let result = spawnSync(cmd, args, { encoding: 'utf8', shell: false });
      if (result.error && process.platform === 'win32') {
        result = spawnSync([cmd, ...args].join(' '), { encoding: 'utf8', shell: true });
      }
      return { status: result.status, stdout: result.stdout || '' };
    });
  const attempt = run('openspec', ['--version']);
  if (attempt.status === 0) {
    return {
      ok: true,
      version: String(attempt.stdout || '').trim().split(/\r?\n/)[0] || 'unknown',
    };
  }
  return { ok: false, version: null };
}

/**
 * Map forgekit environment ids → OpenSpec tool ids (mostly identity).
 * Entries mapped to `null` are skipped when passing `--tools` to `openspec init`.
 * @type {Record<string, string | null>}
 */
const OPENSPEC_TOOL_ID = { copilot: 'github-copilot', antigravity: null };

/**
 * @param {string[]} agentIds forgekit environment ids
 * @returns {string[]} OpenSpec tool ids
 */
export function toOpenSpecToolIds(agentIds) {
  return /** @type {string[]} */ (
    agentIds
      .map((id) => (id in OPENSPEC_TOOL_ID ? OPENSPEC_TOOL_ID[id] : id))
      .filter(Boolean)
  );
}

/**
 * Install the OpenSpec CLI (if missing) and run `openspec init` in the project.
 * Interactive: inherits stdio so `openspec init` can prompt — unless `tools`
 * is given, in which case those tools are configured non-interactively
 * (`openspec init --tools <ids>`), skipping OpenSpec's own tool picker.
 *
 * @param {string} cwd
 * @param {{ runCommand?: Function, interactive?: boolean, tools?: string[] }} [opts]
 * @returns {{ ok: boolean, steps: { step: string, ok: boolean, detail?: string }[] }}
 */
export function setupOpenSpec(cwd, opts = {}) {
  /** @type {{ step: string, ok: boolean, detail?: string }[]} */
  const steps = [];

  const runInherit =
    opts.runCommand ??
    ((cmd, args) => {
      let result = spawnSync(cmd, args, { stdio: 'inherit', shell: false, cwd });
      if (result.error && process.platform === 'win32') {
        result = spawnSync([cmd, ...args].join(' '), {
          stdio: 'inherit',
          shell: true,
          cwd,
        });
      }
      return { status: result.status, error: result.error };
    });

  const cli = checkOpenSpecCliQuick(opts.runCommand);
  if (!cli.ok) {
    const install = runInherit('npm', ['install', '-g', OPENSPEC_PACKAGE]);
    const ok = install.status === 0;
    steps.push({
      step: OPENSPEC_INSTALL_CMD,
      ok,
      detail: ok ? undefined : String(install.error ?? `exit ${install.status}`),
    });
    if (!ok) return { ok: false, steps };
  } else {
    steps.push({ step: `openspec CLI present (${cli.version})`, ok: true });
  }

  if (hasOpenSpecConfig(cwd)) {
    steps.push({ step: 'openspec/config.yaml already present', ok: true });
    return { ok: true, steps };
  }

  const tools = opts.tools?.length ? toOpenSpecToolIds(opts.tools) : null;
  const initArgs = tools ? ['init', '--tools', tools.join(',')] : ['init'];
  const init = runInherit('openspec', initArgs);
  const initOk = init.status === 0;
  steps.push({
    step: `openspec ${initArgs.join(' ')}`,
    ok: initOk,
    detail: initOk ? undefined : String(init.error ?? `exit ${init.status}`),
  });
  return { ok: initOk && hasOpenSpecConfig(cwd), steps };
}
