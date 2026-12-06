import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { assertTarget, classifyFile } from './classify.mjs';
import { discoverAreas, resolveAreaSelection } from './areas.mjs';

test('assertTarget enforces strict mutual exclusion between tests and code', () => {
  assert.equal(assertTarget('tests'), 'tests');
  assert.equal(assertTarget('code'), 'code');
  assert.equal(assertTarget(' TESTS '), 'tests');

  for (const bad of ['', null, undefined, 'both', 'all', 'tests,code', 'code,tests', 'docs']) {
    assert.throws(() => assertTarget(bad), /mutually exclusive|Missing required|Invalid --target/i);
  }
});

test('classifyFile separates code from all test/QA artifact categories', () => {
  assert.deepEqual(classifyFile('src/billing/invoice.ts').kind, 'code');
  assert.deepEqual(classifyFile('packages/api/index.mjs').kind, 'code');

  assert.deepEqual(classifyFile('src/billing/invoice.test.ts'), {
    kind: 'tests',
    testCategory: 'unit_or_spec',
    ext: '.ts',
  });
  assert.deepEqual(classifyFile('e2e/checkout.spec.ts'), {
    kind: 'tests',
    testCategory: 'integration_or_e2e',
    ext: '.ts',
  });
  assert.deepEqual(classifyFile('perf/burst-checkout.js'), {
    kind: 'tests',
    testCategory: 'perf_load_burst',
    ext: '.js',
  });
  assert.deepEqual(classifyFile('mocks/payment-mock-server.mjs'), {
    kind: 'tests',
    testCategory: 'mock_or_stub',
    ext: '.mjs',
  });
  assert.deepEqual(classifyFile('tests/__fixtures__/orders.json'), {
    kind: 'tests',
    testCategory: 'fixture_or_snapshot',
    ext: '.json',
  });
  assert.deepEqual(classifyFile('vitest.config.ts'), {
    kind: 'tests',
    testCategory: 'test_helper_or_config',
    ext: '.ts',
  });

  // Lockfiles, build output, and minified bundles are excluded.
  assert.equal(classifyFile('package-lock.json').kind, 'other');
  assert.equal(classifyFile('dist/bundle.js').kind, 'other');
  assert.equal(classifyFile('public/app.min.js').kind, 'other');
});

test('discoverAreas finds workspaces and standalone test harnesses and supports single-area selection', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'debloat-areas-'));
  try {
    fs.writeFileSync(
      path.join(dir, 'package.json'),
      JSON.stringify({ name: 'demo', workspaces: ['packages/*'] }),
      'utf8',
    );
    fs.mkdirSync(path.join(dir, 'packages', 'api', 'src'), { recursive: true });
    fs.mkdirSync(path.join(dir, 'packages', 'web', 'src'), { recursive: true });
    fs.mkdirSync(path.join(dir, 'e2e'), { recursive: true });
    fs.mkdirSync(path.join(dir, 'mocks'), { recursive: true });

    fs.writeFileSync(
      path.join(dir, 'packages', 'api', 'package.json'),
      JSON.stringify({ name: '@demo/api' }),
    );
    fs.writeFileSync(
      path.join(dir, 'packages', 'web', 'package.json'),
      JSON.stringify({ name: '@demo/web' }),
    );
    fs.writeFileSync(path.join(dir, 'packages', 'api', 'src', 'index.mjs'), 'export const a = 1;\nexport const b = 2;\n');
    fs.writeFileSync(path.join(dir, 'packages', 'api', 'src', 'index.test.mjs'), 'import assert from "node:assert";\nassert.equal(1, 1);\n');
    fs.writeFileSync(path.join(dir, 'packages', 'web', 'src', 'app.mjs'), 'export const ui = () => 1;\n');
    fs.writeFileSync(path.join(dir, 'e2e', 'smoke.mjs'), 'console.log("e2e");\n');
    fs.writeFileSync(path.join(dir, 'mocks', 'server.mjs'), 'export const start = () => {};\n');

    const codeAreas = discoverAreas(dir, 'code');
    assert.equal(codeAreas.multiple_areas, true);
    assert.deepEqual(
      codeAreas.areas.map((a) => a.id).sort(),
      ['packages-api', 'packages-web'],
    );

    const single = resolveAreaSelection(codeAreas, 'packages-api');
    assert.equal(single.areaId, 'packages-api');
    assert.deepEqual(single.files, ['packages/api/src/index.mjs']);

    const testAreas = discoverAreas(dir, 'tests');
    assert.equal(testAreas.multiple_areas, true);
    assert.ok(testAreas.areas.some((a) => a.id === 'packages-api'));
    assert.ok(testAreas.areas.some((a) => a.id === 'e2e'));
    assert.ok(testAreas.areas.some((a) => a.id === 'mocks'));

    assert.throws(() => resolveAreaSelection(codeAreas, 'does-not-exist'), /Unknown area/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
