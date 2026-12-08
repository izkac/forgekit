import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { DEFAULTS_PATH, expandPace, resolveEffectivePreferences, writeLocalPreferences } from './preferences.mjs';
import { resolveQualityConfig } from './quality-config.mjs';

function tmp(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

test('pace presets include quality family and scale cleanup while keeping measurement on', () => {
  const defaults = JSON.parse(fs.readFileSync(DEFAULTS_PATH, 'utf8'));
  assert.deepEqual(expandPace({ pace: 'thorough', defaults }).quality, { measure: true, cleanup: 'auto' });
  assert.deepEqual(expandPace({ pace: 'standard', defaults }).quality, { measure: true, cleanup: 'auto' });
  assert.deepEqual(expandPace({ pace: 'brisk', defaults }).quality, { measure: true, cleanup: 'report-only' });
  assert.deepEqual(expandPace({ pace: 'lite', defaults }).quality, { measure: true, cleanup: 'report-only' });
});

test('local preference override updates quality.cleanup while keeping quality.measure true', () => {
  const dir = tmp('forge-qcfg-local-');
  try {
    const forgeDir = path.join(dir, '.forge');
    writeLocalPreferences({ forgeDir, patch: { quality: { cleanup: 'off' } } });
    const eff = resolveEffectivePreferences({ cwd: dir, forgeDir });
    assert.equal(eff.effective.quality.measure, true);
    assert.equal(eff.effective.quality.cleanup, 'off');

    const resolved = resolveQualityConfig({ cwd: dir, forgeDir });
    assert.equal(resolved.enabled, true);
    assert.equal(resolved.cleanup, 'off');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('project config defaults enabled when quality key is omitted', () => {
  const dir = tmp('forge-qcfg-default-');
  try {
    const cfg = resolveQualityConfig({ cwd: dir });
    assert.equal(cfg.enabled, true);
    assert.equal(cfg.cleanup, 'auto');
    assert.equal(cfg.thresholds.minSloc, 30);
    assert.equal(cfg.thresholds.maxCyclomaticActionable, 15);
    assert.equal(cfg.thresholds.duplicateWindow, 6);
    assert.deepEqual(cfg.exclude, []);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('project quality.enabled=false is a hard kill switch local and session prefs cannot override', () => {
  const dir = tmp('forge-qcfg-kill-');
  try {
    const forgeDir = path.join(dir, '.forge');
    fs.mkdirSync(forgeDir, { recursive: true });
    fs.writeFileSync(
      path.join(forgeDir, 'config.json'),
      JSON.stringify({ quality: { enabled: false } }, null, 2),
      'utf8',
    );
    writeLocalPreferences({ forgeDir, patch: { quality: { cleanup: 'auto', measure: true } } });

    const cfg = resolveQualityConfig({
      cwd: dir,
      forgeDir,
      session: { preferencesOverride: { quality: { cleanup: 'auto', measure: true } } },
    });
    assert.equal(cfg.enabled, false);
    assert.equal(cfg.cleanup, 'off');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('invalid project quality config values warn and fall back to built-in defaults', () => {
  const dir = tmp('forge-qcfg-invalid-');
  try {
    const forgeDir = path.join(dir, '.forge');
    fs.mkdirSync(forgeDir, { recursive: true });
    fs.writeFileSync(
      path.join(forgeDir, 'config.json'),
      JSON.stringify({
        quality: {
          enabled: 'yes-please',
          cleanup: 'magic',
          minSloc: -5,
          maxCyclomaticActionable: 0,
          duplicateWindow: 1,
          exclude: 'not-an-array',
        },
      }),
      'utf8',
    );
    /** @type {string[]} */
    const warnings = [];
    const cfg = resolveQualityConfig({ cwd: dir, forgeDir, warn: (m) => warnings.push(m) });
    assert.equal(cfg.enabled, true);
    assert.equal(cfg.cleanup, 'auto');
    assert.equal(cfg.thresholds.minSloc, 30);
    assert.equal(cfg.thresholds.maxCyclomaticActionable, 15);
    assert.equal(cfg.thresholds.duplicateWindow, 6);
    assert.deepEqual(cfg.exclude, []);
    assert.ok(warnings.length >= 4);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('precedence: session override beats local prefs beats project config beats pace preset', () => {
  const dir = tmp('forge-qcfg-prec-');
  try {
    const forgeDir = path.join(dir, '.forge');
    fs.mkdirSync(forgeDir, { recursive: true });
    fs.writeFileSync(
      path.join(forgeDir, 'config.json'),
      JSON.stringify({ quality: { cleanup: 'report-only', minSloc: 45, exclude: ['**/gen/**'] } }),
      'utf8',
    );
    const fromProject = resolveQualityConfig({ cwd: dir, forgeDir });
    assert.equal(fromProject.cleanup, 'report-only');
    assert.equal(fromProject.thresholds.minSloc, 45);
    assert.deepEqual(fromProject.exclude, ['**/gen/**']);

    writeLocalPreferences({ forgeDir, patch: { quality: { cleanup: 'off' } } });
    const fromLocal = resolveQualityConfig({ cwd: dir, forgeDir });
    assert.equal(fromLocal.cleanup, 'off');

    const fromSession = resolveQualityConfig({
      cwd: dir,
      forgeDir,
      session: { preferencesOverride: { quality: { cleanup: 'auto' } } },
    });
    assert.equal(fromSession.cleanup, 'auto');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('hotspot thresholds default and are configurable', async () => {
  const { resolveQualityConfig } = await import('./quality-config.mjs');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-qcfg-hotspot-'));
  fs.mkdirSync(path.join(dir, '.forge'), { recursive: true });
  const write = (quality) => fs.writeFileSync(path.join(dir, '.forge', 'config.json'), JSON.stringify({ quality }));
  write({});
  let cfg = resolveQualityConfig({ cwd: dir, warn: () => {} });
  assert.equal(cfg.thresholds.hotspotCyclomatic, 40);
  assert.equal(cfg.thresholds.hotspotSloc, 200);
  assert.equal(cfg.thresholds.hotspotGrowthSloc, 10);
  write({ hotspotCyclomatic: 30, hotspotSloc: 150, hotspotGrowthSloc: 5 });
  cfg = resolveQualityConfig({ cwd: dir, warn: () => {} });
  assert.deepEqual(
    [cfg.thresholds.hotspotCyclomatic, cfg.thresholds.hotspotSloc, cfg.thresholds.hotspotGrowthSloc],
    [30, 150, 5],
  );
  fs.rmSync(dir, { recursive: true, force: true });
});
