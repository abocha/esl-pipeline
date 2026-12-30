import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const guard = fileURLToPath(new URL('./assert-test-unit-scripts.mjs', import.meta.url));

test('packages with tests must declare both the local and the hosted unit script', () => {
  const root = mkdtempSync(path.join(os.tmpdir(), 'unit-script-guard-'));
  const packageDir = path.join(root, 'packages', 'sample');
  const runGuard = (scripts) => {
    writeFileSync(path.join(packageDir, 'package.json'), JSON.stringify({ scripts }));
    return spawnSync(process.execPath, [guard], { cwd: root, encoding: 'utf8' });
  };
  try {
    mkdirSync(path.join(packageDir, 'tests'), { recursive: true });
    writeFileSync(path.join(packageDir, 'tests', 'sample.test.ts'), '');

    assert.equal(runGuard({ 'test:unit': 'x', 'test:unit:prebuilt': 'x' }).status, 0);
    const missingPrebuilt = runGuard({ 'test:unit': 'x' });
    assert.equal(missingPrebuilt.status, 1);
    assert.match(missingPrebuilt.stderr, /sample.*test:unit:prebuilt/u);
    assert.equal(runGuard({ 'test:unit:prebuilt': 'x' }).status, 1);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
