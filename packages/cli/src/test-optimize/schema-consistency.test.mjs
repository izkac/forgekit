import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { SCORE_BANDS } from '../debloat/metrics.mjs';
import {
  MODES,
  OPTIMIZE_PHASES,
  ACTION_CATEGORIES,
  RISK_TIERS,
  PRIORITIES,
  ACTION_STATUSES,
  VERIFICATION_STATUSES,
} from './lib.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, '..', '..', '..', '..');
const skillSchemaPath = path.join(repoRoot, 'skills', 'test-optimize', 'reference', 'report-schema.json');
const runtimeSchemaPath = path.join(__dirname, 'schema.json');
const skillMdPath = path.join(repoRoot, 'skills', 'test-optimize', 'SKILL.md');

const skillSchema = JSON.parse(fs.readFileSync(skillSchemaPath, 'utf8'));
const runtimeSchema = JSON.parse(fs.readFileSync(runtimeSchemaPath, 'utf8'));
const sorted = (arr) => [...arr].sort();

test('skill report-schema.json and runtime schema.json are byte-identical contracts', () => {
  assert.deepEqual(skillSchema, runtimeSchema);
});

test('schema enums stay in sync with runtime validators', () => {
  assert.deepEqual(sorted(skillSchema.properties.mode.enum), sorted(MODES));
  assert.deepEqual(sorted(skillSchema.$defs.scan.properties.risk.properties.band.enum), sorted(SCORE_BANDS));
  assert.deepEqual(sorted(skillSchema.$defs.action.properties.phase.enum), sorted(OPTIMIZE_PHASES));
  assert.deepEqual(sorted(skillSchema.$defs.action.properties.category.enum), sorted(ACTION_CATEGORIES));
  assert.deepEqual(sorted(skillSchema.$defs.action.properties.priority.enum), sorted(PRIORITIES));
  assert.deepEqual(sorted(skillSchema.$defs.action.properties.risk_tier.enum), sorted(RISK_TIERS));
  assert.deepEqual(sorted(skillSchema.$defs.action.properties.status.enum), sorted(ACTION_STATUSES));
  assert.deepEqual(
    sorted(skillSchema.$defs.verificationEntry.properties.status.enum),
    sorted(VERIFICATION_STATUSES),
  );
});

test('skills/test-optimize/SKILL.md declares name: test-optimize and allows model discovery', () => {
  const md = fs.readFileSync(skillMdPath, 'utf8');
  assert.match(md, /^---\r?\n[\s\S]*name:\s*test-optimize\b/m);
  assert.doesNotMatch(md, /disable-model-invocation:\s*true/);
  assert.match(md, /test-optimize areas/);
  assert.match(md, /test-optimize scan/);
  assert.match(md, /test-optimize profile/);
  assert.match(md, /--fail-on-coverage-drop/);
});
