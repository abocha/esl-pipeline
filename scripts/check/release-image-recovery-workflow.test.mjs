import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

import { completeBundle } from '../release/complete-ecr-bundle.mjs';

const recovery = readFileSync(
  new URL('../../.github/workflows/recover-release-image-bundle.yml', import.meta.url),
  'utf8',
);

test('release image recovery reuses selected manifests and verifies the complete bundle', () => {
  assert.match(recovery, /workflow_dispatch:/u);
  assert.match(recovery, /environment: ecr-release/u);
  assert.match(recovery, /id-token: write/u);
  assert.match(recovery, /complete-ecr-bundle\.mjs recover/u);
  assert.doesNotMatch(recovery, /ghcr|packages: write/iu);
  for (const target of ['batch_frontend', 'telegram_ops_bot']) {
    assert.match(recovery, new RegExp(`reuse_${target}:`, 'u'));
  }
  assert.doesNotMatch(recovery, /reuse_batch_backend|reuse_image batch-backend/iu);
  assert.match(
    recovery,
    /verify-backend-image-version\.mjs "\$backend_image" "\$\{RELEASE_TAG#v\}"/u,
  );
});

const sha = 'a'.repeat(40);
const previousSha = 'b'.repeat(40);
const version = 'v1.0.1';
const previous = 'v1.0.0';
const backend = `sha256:${'1'.repeat(64)}`;
const frontend = `sha256:${'2'.repeat(64)}`;
const bot = `sha256:${'3'.repeat(64)}`;
const env = {
  RELEASE_SHA: sha,
  RELEASE_TAG: version,
  PREVIOUS_TAG: previous,
  BACKEND_DIGEST: backend,
  FRONTEND_DIGEST: frontend,
  REUSE_TELEGRAM_OPS_BOT: 'true',
};

function fixture() {
  const tags = {
    'batch-backend': { [sha]: backend, [version]: backend },
    'batch-frontend': { [sha]: frontend, [version]: frontend },
    'telegram-ops-bot': { [previous]: bot, [previousSha]: bot },
  };
  const writes = [];
  function run(command, args) {
    if (command === 'git') return previousSha;
    assert.equal(command, 'aws');
    const value = (flag) => args[args.indexOf(flag) + 1];
    const images = tags[value('--repository-name').split('/')[1]];
    if (args[1] === 'put-image') {
      const tag = value('--image-tag');
      if (images[tag]) throw new Error('Immutable tag already exists');
      if (value('--image-manifest') !== 'bot manifest') throw new Error('Unexpected manifest');
      writes.push(tag);
      images[tag] = value('--image-digest');
      return;
    }
    assert.equal(args[1], 'batch-get-image');
    const digest = images[value('--image-ids').slice('imageTag='.length)];
    return JSON.stringify(
      digest
        ? { images: [{ imageId: { imageDigest: digest }, imageManifest: 'bot manifest' }] }
        : { images: [], failures: [{ failureCode: 'ImageNotFound' }] },
    );
  }
  return { tags, run, writes };
}

test('publish checks build digests and recovery fills only missing immutable tags', () => {
  const { tags, run, writes } = fixture();
  completeBundle('publish', env, run);
  assert.deepEqual(writes, [sha, version]);
  assert.equal(tags['telegram-ops-bot'][sha], bot);
  delete tags['telegram-ops-bot'][version];
  completeBundle('recover', env, run);
  assert.deepEqual(writes, [sha, version, version]);
});

test('missing or conflicting ECR refs block the bundle before any retagging', () => {
  for (const [name, tag, digest] of [
    ['batch-backend', sha, undefined],
    ['batch-frontend', version, undefined],
    ['batch-frontend', version, bot],
    ['telegram-ops-bot', previous, undefined],
    ['telegram-ops-bot', previousSha, frontend],
    ['telegram-ops-bot', version, frontend],
  ]) {
    const { tags, run, writes } = fixture();
    tags[name][tag] = digest;
    assert.throws(() => completeBundle('recover', env, run), /ECR/u);
    assert.deepEqual(writes, []);
  }
  const { run, writes } = fixture();
  assert.throws(
    () => completeBundle('publish', { ...env, FRONTEND_DIGEST: bot }, run),
    /mismatch/u,
  );
  assert.deepEqual(writes, []);
});
