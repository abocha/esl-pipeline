import { strict as assert } from 'node:assert';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

import { duplicateLearnerFlags } from './check-learner-env-duplicates.mjs';

test('finds duplicate pilot keys without matching comments or multiline values', () => {
  const data = [
    '# STUDENT_PORTAL_ENABLED=false',
    ' export STUDENT_PORTAL_ENABLED = true',
    'STUDENT_PORTAL_ENABLED=false',
    'STUDENT_BOOKING_ENABLED=true',
    'NOTE="quoted text',
    'STUDENT_BOOKING_ENABLED=false',
    '"',
    'STUDENT_PORTAL_PILOT_EMAIL=do-not-print@example.test',
    'STUDENT_PORTAL_PILOT_EMAIL=also-private@example.test',
    'STUDENT_DETAILED_NOTICES_ENABLED=true',
    'STUDENT_DETAILED_NOTICES_ENABLED=false',
  ].join('\r\n');
  assert.deepEqual(duplicateLearnerFlags(data), [
    'STUDENT_DETAILED_NOTICES_ENABLED',
    'STUDENT_PORTAL_ENABLED',
    'STUDENT_PORTAL_PILOT_EMAIL',
  ]);
  const dir = mkdtempSync(join(tmpdir(), 'learner-flags-'));
  try {
    const file = join(dir, 'fixture.env');
    writeFileSync(file, data);
    const result = spawnSync(
      process.execPath,
      [new URL('./check-learner-env-duplicates.mjs', import.meta.url).pathname, file],
      { encoding: 'utf8' },
    );
    assert.equal(result.status, 1);
    assert.equal(result.stdout, '');
    assert.match(result.stderr, /STUDENT_PORTAL_PILOT_EMAIL/);
    assert.doesNotMatch(result.stderr, /example\.test|false|true|quoted text/);
  } finally {
    rmSync(dir, { force: true, recursive: true });
  }
});
