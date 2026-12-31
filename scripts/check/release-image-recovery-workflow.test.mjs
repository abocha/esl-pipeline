import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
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
const docker = 'application/vnd.docker.distribution.manifest.v2+json';
const oci = 'application/vnd.oci.image.manifest.v1+json';
const manifests = new Map();
for (const name of ['backend', 'frontend', 'bot']) {
  const manifest = `{ "schemaVersion": 2, "annotations": { "name": "${name}" } }\n`;
  manifests.set(`sha256:${createHash('sha256').update(manifest).digest('hex')}`, manifest);
}
const [backend, frontend, bot] = manifests.keys();
const env = {
  RELEASE_SHA: sha,
  RELEASE_TAG: version,
  PREVIOUS_TAG: previous,
  BACKEND_DIGEST: backend,
  FRONTEND_DIGEST: frontend,
  REUSE_TELEGRAM_OPS_BOT: 'true',
};

function fixture(mediaType) {
  const tags = {
    'batch-backend': { [sha]: backend, [version]: backend },
    'batch-frontend': { [sha]: frontend, [version]: frontend },
    'telegram-ops-bot': { [previous]: bot, [previousSha]: bot },
  };
  const writes = [];
  const source = {
    imageId: { imageDigest: bot },
    imageManifest: manifests.get(bot),
    imageManifestMediaType: mediaType,
  };
  function run(command, args) {
    if (command === 'git') return previousSha;
    assert.equal(command, 'aws');
    const value = (flag) => args[args.indexOf(flag) + 1];
    const images = tags[value('--repository-name').split('/')[1]];
    if (args[1] === 'put-image') {
      const tag = value('--image-tag');
      if (images[tag]) throw new Error('Immutable tag already exists');
      if (value('--image-manifest') !== manifests.get(bot) || value('--image-digest') !== bot)
        throw new Error('Unexpected manifest or digest');
      if (
        mediaType
          ? value('--image-manifest-media-type') !== mediaType
          : args.includes('--image-manifest-media-type')
      )
        throw new Error('Unexpected manifest media type');
      writes.push(tag);
      images[tag] = value('--image-digest');
      return;
    }
    assert.equal(args[1], 'batch-get-image');
    assert.deepEqual(args.slice(args.indexOf('--accepted-media-types'), args.indexOf('--output')), [
      '--accepted-media-types',
      docker,
      oci,
    ]);
    const tag = value('--image-ids').slice('imageTag='.length);
    const digest = images[tag];
    if (!digest)
      return JSON.stringify({ images: [], failures: [{ failureCode: 'ImageNotFound' }] });
    const image =
      tag === previous
        ? source
        : { imageId: { imageDigest: digest }, imageManifest: manifests.get(digest) };
    return JSON.stringify({ images: [image] });
  }
  return { tags, run, writes, source };
}

test('publish checks build digests and recovery fills only missing immutable tags', () => {
  for (const type of [oci, docker, undefined]) {
    const { tags, run, writes } = fixture(type);
    completeBundle('publish', env, run);
    assert.deepEqual(writes, [sha, version]);
    assert.equal(tags['telegram-ops-bot'][sha], bot);
    delete tags['telegram-ops-bot'][version];
    completeBundle('recover', env, run);
    assert.deepEqual(writes, [sha, version, version]);
  }
});

test('invalid source data fails before any immutable tags are written', () => {
  for (const invalid of [
    { imageId: undefined },
    { imageId: { imageDigest: 'invalid' } },
    { imageManifest: undefined },
    { imageManifest: {} },
    { imageManifest: '' },
    { imageManifest: manifests.get(bot).trim() },
    { imageManifestMediaType: 'application/vnd.oci.image.index.v1+json' },
  ]) {
    const { run, writes, source } = fixture(oci);
    Object.assign(source, invalid);
    assert.throws(() => completeBundle('recover', env, run), /ECR/u);
    assert.deepEqual(writes, []);
  }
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
