import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { TARGETS } from './classify.mjs';
import { SCORE_BANDS } from './metrics.mjs';
import {
  MODES,
  ALL_ACTION_CATEGORIES,
  RISK_TIERS,
  PRIORITIES,
  ACTION_STATUSES,
  VERIFICATION_STATUSES,
} from './lib.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, '..', '..', '..', '..');
const skillSchemaPath = path.join(repoRoot, 'skills', 'debloat', 'reference', 'report-schema.json');
const runtimeSchemaPath = path.join(__dirname, 'schema.json');
const skillMdPath = path.join(repoRoot, 'skills', 'debloat', 'SKILL.md');

const skillSchema = JSON.parse(fs.readFileSync(skillSchemaPath, 'utf8'));
const runtimeSchema = JSON.parse(fs.readFileSync(runtimeSchemaPath, 'utf8'));
const sorted = (arr) => [...arr].sort();

test('skill report-schema.json and runtime schema.json are byte-identical contracts', () => {
  assert.deepEqual(skillSchema, runtimeSchema);
});

test('schema enums stay in sync with runtime validators', () => {
  assert.deepEqual(sorted(skillSchema.properties.mode.enum), sorted(MODES));
  assert.deepEqual(sorted(skillSchema.properties.target.enum), sorted(TARGETS));
  assert.deepEqual(
    sorted(skillSchema.$defs.metrics.properties.complexity.properties.band.enum),
    sorted(SCORE_BANDS),
  );
  assert.deepEqual(
    sorted(skillSchema.$defs.metrics.properties.bloat.properties.band.enum),
    sorted(SCORE_BANDS),
  );
  assert.deepEqual(
    sorted(skillSchema.$defs.action.properties.category.enum),
    sorted(ALL_ACTION_CATEGORIES),
  );
  assert.deepEqual(
    sorted(skillSchema.$defs.action.properties.priority.enum),
    sorted(PRIORITIES),
  );
  assert.deepEqual(
    sorted(skillSchema.$defs.action.properties.risk_tier.enum),
    sorted(RISK_TIERS),
  );
  assert.deepEqual(
    sorted(skillSchema.$defs.action.properties.status.enum),
    sorted(ACTION_STATUSES),
  );
  assert.deepEqual(
    sorted(skillSchema.$defs.verificationEntry.properties.status.enum),
    sorted(VERIFICATION_STATUSES),
  );
});

test('skills/debloat/SKILL.md declares name: debloat and allows model discovery', () => {
  const md = fs.readFileSync(skillMdPath, 'utf8');
  assert.match(md, /^---\r?\n[\s\S]*name:\s*debloat\b/m);
  assert.doesNotMatch(md, /disable-model-invocation:\s*true/);
  assert.match(md, /debloat areas --target/);
  assert.match(md, /debloat new --mode analyze/);
  assert.match(md, /debloat new --mode clean/);
});
