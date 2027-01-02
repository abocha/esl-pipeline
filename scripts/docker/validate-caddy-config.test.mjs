import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';

import { buildCaddyValidateArgs } from './validate-caddy-config.mjs';

const caddyfile = readFileSync(new URL('../../deploy/caddy/Caddyfile', import.meta.url), 'utf8');
const productionCompose = readFileSync(
  new URL('../../docker-compose.prod.yml', import.meta.url),
  'utf8',
);

test('builds caddy validate docker args with an absolute Caddyfile bind mount', () => {
  const repoRoot = path.resolve('D:/code/esl-pipeline');
  const args = buildCaddyValidateArgs({ repoRoot });

  assert.deepEqual(args.slice(0, 3), ['run', '--rm', '-v']);
  assert.match(args[3], /deploy[\\/]caddy[\\/]Caddyfile:\/etc\/caddy\/Caddyfile:ro$/);
  assert.doesNotMatch(args[3], /\$\{PWD\}/);
  assert.equal(path.isAbsolute(args[3].split(':/etc/caddy/Caddyfile:ro')[0]), true);
  const image = productionCompose.match(/^ {2}caddy-edge:\s*\n {4}image: (\S+)$/mu)?.[1];
  assert.ok(image);
  assert.deepEqual(args.slice(-5), [
    image,
    'caddy',
    'validate',
    '--config',
    '/etc/caddy/Caddyfile',
  ]);
});

test('public edge negotiates modern and fallback compression', () => {
  assert.match(caddyfile, /^\s*encode zstd gzip$/mu);
});

test('automatic redirects have an HTTP/1.1 listener and TLS offers HTTP/2', () => {
  assert.match(caddyfile, /^\s*servers :443 \{\s+protocols h1 h2\s+\}/mu);
  assert.match(caddyfile, /^\s*servers :80 \{\s+protocols h1\s+\}/mu);
  assert.match(caddyfile, /^http:\/\/ \{\s+\}$/mu);
});

test('passes a separate opt-in listener to validation and strips teacher credentials', () => {
  const args = buildCaddyValidateArgs();
  assert.ok(args.includes('CADDY_LEARNER_MODE'));
  assert.match(productionCompose, /CADDY_LEARNER_MODE.*:-disabled/);
  const learner = caddyfile.slice(caddyfile.indexOf('(learner-serve)'));
  assert.match(learner, /path_regexp api .*api\/student\//);
  assert.match(learner, /header_up -Authorization/);
  assert.match(learner, /header_up X-ESL-Peer \{remote_host\}/);
  assert.doesNotMatch(learner, /import application/);
});

test('learner origin allows PWA manifest and brand icons while preserving no-store, CSP, and credential stripping', () => {
  const learner = caddyfile.slice(caddyfile.indexOf('(learner-serve)'));
  assert.ok(learner.includes('Cache-Control "private, no-store"'));
  assert.ok(learner.includes("manifest-src 'self'"));
  assert.ok(
    learner.includes(
      String.raw`path_regexp page ^/(portal(/lessons/[0-9a-fA-F-]+)?|portal\.webmanifest|favicon\.svg|apple-touch-icon\.png|portal-icon-(192|512|maskable-512)\.png|assets/[\w.-]+\.(js|mjs|css))$`,
    ),
  );
  assert.ok(learner.includes('header_up -Cookie'));
  assert.ok(learner.includes('header_up -Authorization'));
});
