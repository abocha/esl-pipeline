import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { runDocsChecks } from './docs-check-lib.mjs';
import { buildDocsGardeningReport, buildDocsHealthReport } from './docs-gardening-lib.mjs';

const metaFields = [
  'Audience',
  'Authority Level',
  'Last Verified Against',
  'Owner',
  'Review Cadence',
  'Status',
];

const baseConfig = {
  core_docs: [],
  active_ops_docs: [],
  non_core_docs: ['docs/reference/example.md'],
  meta_required_docs: ['docs/reference/example.md'],
  meta_required_fields: metaFields,
  freshness_days: { non_core: 45 },
  exclude_prefixes: ['docs/archive/'],
  docs_gardening: {
    stale_scan_roots: [],
    route_sources: [],
    golden_set_docs: [],
    plan_lifecycle: {
      route_source: 'docs/plans/README.md',
      allowed_active_statuses: ['active', 'roadmap', 'backlog', 'draft'],
      noneditable_route_sources: [],
    },
  },
};

const staleDate = '2026-01-01';
const now = new Date('2026-03-01T00:00:00.000Z');

test('age is advisory regardless of touched documents or packages', () => {
  const repoRoot = makeRepo({
    'docs/reference/example.md': documentation(staleDate, 'Owned by `@esl-pipeline/example`.'),
  });
  for (const changedFiles of [
    [],
    ['docs/reference/example.md'],
    ['packages/example/src/index.js'],
  ]) {
    const result = runDocsChecks('non_core', { repoRoot, config: baseConfig, changedFiles, now });
    assert.deepEqual(result.errors, []);
    assert.match(result.warnings.join('\n'), /stale-doc-age-only.*example\.md/u);
  }
});

test('structural documentation failures remain blocking alongside PR age warnings', () => {
  const repoRoot = makeRepo({
    'docs/reference/example.md': documentation(
      staleDate,
      '[missing](does-not-exist.md) contains forbidden wording',
    ),
  });
  const config = { ...baseConfig, banned_literals: ['forbidden wording'] };

  const result = runDocsChecks('non_core', {
    repoRoot,
    config,
    now,
  });

  assert.match(result.errors.join('\n'), /broken-link.*does-not-exist\.md/u);
  assert.match(result.errors.join('\n'), /banned-pattern.*forbidden wording/u);
  assert.match(result.warnings.join('\n'), /stale-doc-age-only/u);
});

test('configured PR docs accept angle-bracket links with spaces and percent-decoded paths', () => {
  const repoRoot = makeRepo({
    'docs/reference/example.md': documentation(
      '2026-02-01',
      '[spaced](<guide file.md>) and [encoded](guide%20file.md)',
    ),
    'docs/reference/guide file.md': '# Guide\n',
  });

  const result = runDocsChecks('non_core', {
    repoRoot,
    config: baseConfig,
    now,
  });

  assert.deepEqual(result.errors, []);
});

test('missing freshness metadata remains blocking in PR mode', () => {
  const repoRoot = makeRepo({
    'docs/reference/example.md': documentation(staleDate).replace(
      '- Last Verified Against: 2026-01-01\n',
      '',
    ),
  });

  const result = runDocsChecks('non_core', {
    repoRoot,
    config: baseConfig,
    now,
  });

  assert.match(result.errors.join('\n'), /missing-freshness.*Last Verified Against/u);
});

test('missing required metadata remains blocking in PR mode', () => {
  const repoRoot = makeRepo({
    'docs/reference/example.md': documentation(staleDate).replace('- Owner: test\n', ''),
  });

  const result = runDocsChecks('non_core', {
    repoRoot,
    config: baseConfig,
    now,
  });

  assert.match(result.errors.join('\n'), /missing-meta.*Owner/u);
});

test('invalid freshness metadata remains blocking in PR mode', () => {
  const repoRoot = makeRepo({ 'docs/reference/example.md': documentation('2026-13-01') });

  const result = runDocsChecks('non_core', {
    repoRoot,
    config: baseConfig,
    now,
  });

  assert.match(result.errors.join('\n'), /invalid-freshness.*2026-13-01/u);
});

test('full docs health and gardening reports keep age-driven stale documents visible', () => {
  const repoRoot = makeRepo({ 'docs/reference/example.md': documentation(staleDate) });

  const health = buildDocsHealthReport({ repoRoot, config: baseConfig, now });
  const gardening = buildDocsGardeningReport({
    repoRoot,
    config: baseConfig,
    now,
    generatedAt: now.toISOString(),
  });

  assert.deepEqual(health.checks.non_core.errors, []);
  assert.match(health.checks.non_core.warnings.join('\n'), /stale-doc-age-only.*example\.md/u);
  assert.equal(gardening.summary.status, 'clean');
  assert.equal(gardening.summary.hardGateCount, 0);
  assert.deepEqual(gardening.checks.non_core.errors, []);
  assert.match(gardening.checks.non_core.warnings.join('\n'), /stale-doc-age-only.*example\.md/u);
  assert.equal(gardening.issue.action, 'close');
});

function makeRepo(files) {
  const repoRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'docs-check-test-'));
  for (const [relativePath, content] of Object.entries(files)) {
    const absolutePath = path.join(repoRoot, relativePath);
    fs.mkdirSync(path.dirname(absolutePath), { recursive: true });
    fs.writeFileSync(absolutePath, content, 'utf8');
  }
  return repoRoot;
}

function documentation(lastVerified, body = '') {
  return [
    '# Example',
    '',
    '## Meta',
    ...metaFields.map(
      (field) => `- ${field}: ${field === 'Last Verified Against' ? lastVerified : 'test'}`,
    ),
    '',
    body,
    '',
  ].join('\n');
}

test('ordinary guides can omit a review stamp but cannot supply a malformed one', () => {
  const config = { ...baseConfig, meta_required_docs: [] };
  for (const [body, errors] of [
    ['# Guide', 0],
    ['The Last Verified Against: convention is optional.', 0],
    ['# Guide\n- Last Verified Against: 2026-02-30', 1],
    ['# Guide\n- Last Verified Against: unknown', 1],
  ]) {
    const repoRoot = makeRepo({ 'docs/reference/example.md': body });
    assert.equal(runDocsChecks('non_core', { repoRoot, config, now }).errors.length, errors);
  }
});
